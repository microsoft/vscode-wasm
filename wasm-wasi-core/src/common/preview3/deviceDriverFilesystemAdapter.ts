/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import type { BrowserDirectoryEntryStream, BrowserFilesystemDescriptor } from '@bytecodealliance/preview2-shim/filesystem';
import type { DescriptorFlags, DescriptorStat, DescriptorType, OpenFlags, PathFlags } from '@bytecodealliance/preview2-shim/interfaces/wasi-filesystem-types';
import type { InputStream, OutputStream } from '@bytecodealliance/preview2-shim/interfaces/wasi-io-streams';
import type { BrowserFilesystemAdapter } from '@bytecodealliance/preview3-shim/filesystem';

/**
 * Backs the Preview 2/3 filesystem shim with a wasip1 `FileSystemDeviceDriver`, so a
 * wasip1 mount and a Preview 3 mount of the same folder share one driver.
 *
 * The shim's `Descriptor` contract needs `getType`, `stat`, `openAt` and `readDirectory`
 * to answer synchronously, but every driver call is asynchronous. The adapter therefore
 * walks the directory tree once (names, types and sizes, no content) in
 * `loadDeviceDriverCapability`. Entries created on the host after that walk stay
 * invisible until the capability is reloaded. A capability is single-use: dispose of its
 * adapter once, then load a new capability.
 *
 * File content is live. Reads and writes go to the driver when the guest calls them.
 * Mutations (create, truncate, unlink, mkdir) run in order on one queue. The adapter waits
 * for the queue and for all writes in `dispose()` and rethrows the first failure there,
 * because the shim cannot report an error for an operation that already returned.
 *
 * This file does not import `../deviceDriver` or `../fileDescriptor`. The `preview3/`
 * project is ESM with Bundler resolution, and importing the CommonJS wasip1 project
 * would bring back the resolution conflict described in `api.ts`. `DriverLike` and
 * `FdLike` duplicate only the members used here.
 *
 * Not supported: symlinks, hard links, rename, advisory locks, and the synchronous
 * `read` and `write` methods. These report the error code `unsupported`.
 */

const FILETYPE_DIRECTORY = 3;
const OFLAGS_CREAT = 1 << 0;
const OFLAGS_DIRECTORY = 1 << 1;
const OFLAGS_EXCL = 1 << 2;
const ALL_RIGHTS = ~0n;
const LOOKUPFLAGS_SYMLINK_FOLLOW = 1;
const FDFLAGS_NONE = 0;
const MAX_READ_CHUNK = 1n << 20n;
const WALK_BATCH = 32;

interface FdLike {
	readonly fd: number;
}

interface FdProviderLike {
	next(): number;
}

interface ReaddirEntryLike {
	readonly d_type: number;
	readonly d_name: string;
}

interface FilestatLike {
	dev: bigint;
	ino: bigint;
	filetype: number;
	nlink: bigint;
	size: bigint;
	atim: bigint;
	mtim: bigint;
	ctim: bigint;
}

/** Structural subset of `FileSystemDeviceDriver`. */
export interface DriverLike {
	fd_readdir(fileDescriptor: FdLike): Promise<ReaddirEntryLike[]>;
	fd_pread(fileDescriptor: FdLike, offset: bigint, buffers: Uint8Array[]): Promise<number>;
	fd_pwrite(fileDescriptor: FdLike, offset: bigint, buffers: Uint8Array[]): Promise<number>;
	fd_close(fileDescriptor: FdLike): Promise<void>;
	fd_filestat_set_size(fileDescriptor: FdLike, size: bigint): Promise<void>;
	path_filestat_get(fileDescriptor: FdLike, flags: number, path: string, result: FilestatLike): Promise<void>;
	path_open(fileDescriptor: FdLike, dirflags: number, path: string, oflags: number, fs_rights_base: bigint, fs_rights_inheriting: bigint, fdflags: number, fdProvider: FdProviderLike): Promise<FdLike>;
	path_create_directory(fileDescriptor: FdLike, path: string): Promise<void>;
	path_unlink_file(fileDescriptor: FdLike, path: string): Promise<void>;
	path_remove_directory(fileDescriptor: FdLike, path: string): Promise<void>;
	fd_create_prestat_fd(fd: number): Promise<FdLike>;
}

class SimpleFdProvider implements FdProviderLike {
	#counter = 3;
	next(): number {
		return this.#counter++;
	}
}

function fsError(tag: string): { tag: string } {
	return { tag };
}

function unsupported(): never {
	throw fsError('unsupported');
}

function typeTag(isDirectory: boolean): DescriptorType {
	return isDirectory ? 'directory' : 'regular-file';
}

function newFilestat(): FilestatLike {
	return { dev: 0n, ino: 0n, filetype: 0, nlink: 0n, size: 0n, atim: 0n, mtim: 0n, ctim: 0n };
}

interface TreeNode {
	readonly name: string;
	readonly isDirectory: boolean;
	readonly parent?: TreeNode;
	readonly children?: Map<string, TreeNode>;
	size: bigint;
	mtimeNs?: bigint;
	fd?: FdLike;
	opening?: Promise<FdLike>;
	created?: Promise<unknown>;
}

async function walk(driver: DriverLike, fdProvider: FdProviderLike, dirFd: FdLike, node: TreeNode): Promise<void> {
	const entries = (await driver.fd_readdir(dirFd)).filter(entry => entry.d_name !== '.' && entry.d_name !== '..');
	for (let i = 0; i < entries.length; i += WALK_BATCH) {
		await Promise.all(entries.slice(i, i + WALK_BATCH).map(async entry => {
			const isDirectory = entry.d_type === FILETYPE_DIRECTORY;
			const child: TreeNode = { name: entry.d_name, isDirectory, parent: node, size: 0n, ...(isDirectory ? { children: new Map() } : {}) };
			node.children!.set(entry.d_name, child);
			if (isDirectory) {
				const childFd = await driver.path_open(dirFd, 0, entry.d_name, OFLAGS_DIRECTORY, ALL_RIGHTS, ALL_RIGHTS, FDFLAGS_NONE, fdProvider);
				try {
					await walk(driver, fdProvider, childFd, child);
				} finally {
					await driver.fd_close(childFd);
				}
			} else {
				const stat = newFilestat();
				await driver.path_filestat_get(dirFd, LOOKUPFLAGS_SYMLINK_FOLLOW, entry.d_name, stat);
				child.size = stat.size;
				child.mtimeNs = stat.mtim;
			}
		}));
	}
}

export interface DeviceDriverCapability {
	readonly driver: DriverLike;
	readonly fdProvider: FdProviderLike;
	readonly root: TreeNode;
}

/** Walk `driver`'s directory structure once, ready to hand to `DeviceDriverFilesystemAdapter.getRoot`. */
export async function loadDeviceDriverCapability(driver: DriverLike): Promise<DeviceDriverCapability> {
	const fdProvider = new SimpleFdProvider();
	const rootFd = await driver.fd_create_prestat_fd(fdProvider.next());
	const root: TreeNode = { name: '', isDirectory: true, children: new Map(), size: 0n, fd: rootFd };
	await walk(driver, fdProvider, rootFd, root);
	return { driver, fdProvider, root };
}

/** Per-capability state shared by every descriptor the adapter hands out. */
class Session {
	readonly driver: DriverLike;
	readonly fdProvider: FdProviderLike;
	readonly root: TreeNode;
	readonly errors: unknown[] = [];
	readonly #opened: FdLike[] = [];
	readonly #writes: Promise<void>[] = [];
	#chain: Promise<void> = Promise.resolve();

	constructor(capability: DeviceDriverCapability) {
		this.driver = capability.driver;
		this.fdProvider = capability.fdProvider;
		this.root = capability.root;
		if (this.root.fd !== undefined) {
			this.#opened.push(this.root.fd);
		}
	}

	/** Runs `operation` after all previously queued mutations. */
	enqueue<T>(operation: () => Promise<T>): Promise<T> {
		const result = this.#chain.then(operation);
		const settled = result.then(() => undefined, error => { this.errors.push(error); });
		this.#chain = settled;
		result.catch(() => undefined);
		return result;
	}

	trackWrite(write: Promise<void>): void {
		this.#writes.push(write.catch(error => { this.errors.push(error); }));
	}

	ensureFd(node: TreeNode): Promise<FdLike> {
		if (node.fd !== undefined) {
			return Promise.resolve(node.fd);
		}
		node.opening ??= (async () => {
			if (node.created !== undefined) {
				await node.created;
			}
			if (node.fd !== undefined) {
				return node.fd;
			}
			const parentFd = await this.ensureFd(node.parent!);
			const fd = await this.driver.path_open(parentFd, 0, node.name, node.isDirectory ? OFLAGS_DIRECTORY : 0, ALL_RIGHTS, ALL_RIGHTS, FDFLAGS_NONE, this.fdProvider);
			node.fd = fd;
			this.#opened.push(fd);
			return fd;
		})();
		return node.opening;
	}

	adoptFd(node: TreeNode, fd: FdLike): void {
		node.fd = fd;
		this.#opened.push(fd);
	}

	async finish(): Promise<void> {
		await this.#chain;
		await Promise.all(this.#writes);
		for (const fd of this.#opened.splice(0)) {
			try {
				await this.driver.fd_close(fd);
			} catch (error) {
				this.errors.push(error);
			}
		}
	}
}

function splitPath(path: string): string[] {
	if (path.startsWith('/')) {
		throw fsError('not-permitted');
	}
	return path.split('/').filter(segment => segment !== '' && segment !== '.');
}

function step(node: TreeNode, segment: string): TreeNode {
	if (segment === '..') {
		if (node.parent === undefined) {
			throw fsError('not-permitted');
		}
		return node.parent;
	}
	if (node.children === undefined) {
		throw fsError('not-directory');
	}
	const child = node.children.get(segment);
	if (child === undefined) {
		throw fsError('no-entry');
	}
	return child;
}

function resolveNode(start: TreeNode, path: string): TreeNode {
	return splitPath(path).reduce(step, start);
}

/** Resolves all but the last segment. `name` is `undefined` when `path` names `start` itself. */
function resolveParent(start: TreeNode, path: string): { parent: TreeNode; name: string | undefined } {
	const segments = splitPath(path);
	const name = segments.pop();
	if (name === '..') {
		return { parent: segments.concat(name).reduce(step, start), name: undefined };
	}
	const parent = segments.reduce(step, start);
	if (parent.children === undefined) {
		throw fsError('not-directory');
	}
	return { parent, name };
}

class DeviceDriverDescriptor implements BrowserFilesystemDescriptor {

	readonly #session: Session;
	readonly #node: TreeNode;

	constructor(session: Session, node: TreeNode) {
		this.#session = session;
		this.#node = node;
	}

	#writeStream(node: TreeNode, nextOffset: (length: bigint) => bigint): OutputStream {
		const session = this.#session;
		return {
			blockingWriteAndFlush(bytes: Uint8Array): void {
				const length = BigInt(bytes.length);
				const offset = nextOffset(length);
				if (offset + length > node.size) {
					node.size = offset + length;
				}
				session.trackWrite((async () => {
					const fd = await session.ensureFd(node);
					await session.driver.fd_pwrite(fd, offset, [bytes]);
				})());
			},
			blockingFlush(): void { /* every write already goes through to the driver */ }
		} as unknown as OutputStream;
	}

	readViaStream(offset: bigint): InputStream {
		let position = offset;
		const session = this.#session;
		const node = this.#node;
		return {
			async blockingRead(len: bigint): Promise<Uint8Array> {
				const fd = await session.ensureFd(node);
				const buffer = new Uint8Array(Number(len > MAX_READ_CHUNK ? MAX_READ_CHUNK : len));
				const read = await session.driver.fd_pread(fd, position, [buffer]);
				position += BigInt(read);
				if (read === 0) {
					throw fsError('closed');
				}
				return buffer.subarray(0, read);
			}
		} as unknown as InputStream;
	}

	writeViaStream(offset: bigint): OutputStream {
		let position = offset;
		return this.#writeStream(this.#node, length => {
			const at = position;
			position += length;
			return at;
		});
	}

	appendViaStream(): OutputStream {
		const node = this.#node;
		return this.#writeStream(node, () => node.size);
	}

	getType(): DescriptorType {
		return typeTag(this.#node.isDirectory);
	}

	#statOf(node: TreeNode): DescriptorStat {
		const stat: DescriptorStat = { type: typeTag(node.isDirectory), linkCount: 1n, size: node.size };
		if (node.mtimeNs !== undefined) {
			stat.dataModificationTimestamp = { seconds: node.mtimeNs / 1_000_000_000n, nanoseconds: Number(node.mtimeNs % 1_000_000_000n) };
		}
		return stat;
	}

	stat(): DescriptorStat {
		return this.#statOf(this.#node);
	}

	statAt(_pathFlags: PathFlags, path: string): DescriptorStat {
		return this.#statOf(resolveNode(this.#node, path));
	}

	readDirectory(): BrowserDirectoryEntryStream {
		if (!this.#node.children) {
			throw fsError('not-directory');
		}
		const iterator = this.#node.children.entries();
		return {
			readDirectoryEntry() {
				const next = iterator.next();
				if (next.done) {
					return undefined;
				}
				const [name, node] = next.value;
				return { name, type: typeTag(node.isDirectory) };
			}
		};
	}

	openAt(_pathFlags: PathFlags, path: string, openFlags: OpenFlags, _flags: DescriptorFlags): BrowserFilesystemDescriptor {
		const { parent, name } = resolveParent(this.#node, path);
		if (name === undefined) {
			if (openFlags.create) {
				throw fsError('exist');
			}
			return this.#openExisting(parent, openFlags);
		}
		const existing = parent.children!.get(name);
		if (existing !== undefined) {
			if (openFlags.create && openFlags.exclusive) {
				throw fsError('exist');
			}
			return this.#openExisting(existing, openFlags);
		}
		if (!openFlags.create) {
			throw fsError('no-entry');
		}
		if (openFlags.directory) {
			throw fsError('invalid');
		}
		const session = this.#session;
		const child: TreeNode = { name, isDirectory: false, parent, size: 0n };
		parent.children!.set(name, child);
		const exclusive = openFlags.exclusive === true;
		child.created = session.enqueue(async () => {
			const parentFd = await session.ensureFd(parent);
			const fd = await session.driver.path_open(parentFd, 0, name, OFLAGS_CREAT | (exclusive ? OFLAGS_EXCL : 0), ALL_RIGHTS, ALL_RIGHTS, FDFLAGS_NONE, session.fdProvider);
			session.adoptFd(child, fd);
		});
		return new DeviceDriverDescriptor(session, child);
	}

	#openExisting(node: TreeNode, openFlags: OpenFlags): BrowserFilesystemDescriptor {
		if (openFlags.directory && !node.isDirectory) {
			throw fsError('not-directory');
		}
		if (openFlags.truncate) {
			if (node.isDirectory) {
				throw fsError('is-directory');
			}
			this.#truncate(node, 0n);
		}
		return new DeviceDriverDescriptor(this.#session, node);
	}

	#truncate(node: TreeNode, size: bigint): void {
		const session = this.#session;
		node.size = size;
		void session.enqueue(async () => {
			await session.driver.fd_filestat_set_size(await session.ensureFd(node), size);
		});
	}

	createDirectoryAt(path: string): void {
		const { parent, name } = resolveParent(this.#node, path);
		if (name === undefined || parent.children!.has(name)) {
			throw fsError('exist');
		}
		const session = this.#session;
		const child: TreeNode = { name, isDirectory: true, parent, children: new Map(), size: 0n };
		parent.children!.set(name, child);
		child.created = session.enqueue(async () => {
			await session.driver.path_create_directory(await session.ensureFd(parent), name);
		});
	}

	unlinkFileAt(path: string): void {
		const { parent, name } = resolveParent(this.#node, path);
		const child = name === undefined ? undefined : parent.children!.get(name);
		if (name === undefined || child === undefined) {
			throw fsError('no-entry');
		}
		if (child.isDirectory) {
			throw fsError('is-directory');
		}
		parent.children!.delete(name);
		const session = this.#session;
		void session.enqueue(async () => {
			await session.driver.path_unlink_file(await session.ensureFd(parent), name);
		});
	}

	removeDirectoryAt(path: string): void {
		const { parent, name } = resolveParent(this.#node, path);
		const child = name === undefined ? undefined : parent.children!.get(name);
		if (name === undefined || child === undefined) {
			throw fsError('no-entry');
		}
		if (!child.isDirectory) {
			throw fsError('not-directory');
		}
		if (child.children!.size > 0) {
			throw fsError('not-empty');
		}
		parent.children!.delete(name);
		const session = this.#session;
		void session.enqueue(async () => {
			await session.driver.path_remove_directory(await session.ensureFd(parent), name);
		});
	}

	setSize(size: bigint): void {
		if (this.#node.isDirectory) {
			throw fsError('is-directory');
		}
		this.#truncate(this.#node, size);
	}

	advise(): void { /* no hints to give */ }
	syncData(): void { /* writes are not buffered by the adapter */ }
	getFlags(): DescriptorFlags { return {}; }
	setTimes(): void { /* not tracked */ }
	sync(): void { /* writes are not buffered by the adapter */ }
	setTimesAt(): void { /* not tracked */ }
	linkAt(): void { unsupported(); }
	renameAt(): void { unsupported(); }
	symlinkAt(): void { unsupported(); }
	readlinkAt(): string { return unsupported(); }
	isSameObject(other: BrowserFilesystemDescriptor): boolean {
		return other instanceof DeviceDriverDescriptor && other.#node === this.#node;
	}
	metadataHash(): never { return unsupported(); }
	metadataHashAt(): never { return unsupported(); }
	read(): never { return unsupported(); }
	write(): never { return unsupported(); }
}

export class DeviceDriverFilesystemAdapter implements BrowserFilesystemAdapter<DeviceDriverCapability> {
	readonly #sessions: Session[] = [];

	getRoot(capability: DeviceDriverCapability): BrowserFilesystemDescriptor {
		const session = new Session(capability);
		this.#sessions.push(session);
		return new DeviceDriverDescriptor(session, session.root);
	}

	/** Waits for every queued mutation and write, closes the fds the adapter opened, and rethrows the first failure. */
	async dispose(): Promise<void> {
		const sessions = this.#sessions.splice(0);
		await Promise.all(sessions.map(session => session.finish()));
		for (const session of sessions) {
			if (session.errors.length > 0) {
				throw session.errors[0];
			}
		}
	}
}
