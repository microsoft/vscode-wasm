/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import type { BrowserFilesystemAdapter } from '@bytecodealliance/preview3-shim/filesystem';
import type { BrowserFilesystemDescriptor, BrowserDirectoryEntryStream } from '@bytecodealliance/preview2-shim/filesystem';
import type { DescriptorFlags, DescriptorStat, DescriptorType, OpenFlags, PathFlags } from '@bytecodealliance/preview2-shim/interfaces/wasi-filesystem-types';
import type { InputStream, OutputStream } from '@bytecodealliance/preview2-shim/interfaces/wasi-io-streams';

/**
 * Backs the Preview 2/3 filesystem shim's `BrowserFilesystemAdapter` contract
 * directly with a wasip1 `FileSystemDeviceDriver`, instead of mirroring a
 * subtree into memory (as `AsyncDirectoryFilesystemAdapter` does). This is
 * what lets a wasip1 mount and a Preview 3 mount of the same VS Code folder
 * share one live driver instance.
 *
 * This file deliberately does not import `../deviceDriver`/`../fileDescriptor`
 * (the CommonJS, `vscode`-importing wasip1 project) - this whole `preview3/`
 * subtree is its own ESM TypeScript project (needed for
 * `@bytecodealliance/*`'s own module resolution, see `tsconfig.json` here),
 * and crossing that project boundary with a real type import reintroduces
 * the Node16-vs-Bundler resolution conflict `api.ts`'s `loadPreview3Module`
 * comment already documents. `DriverLike`/`FdLike` below are local
 * structural duplicates of just the methods this file calls; the real
 * `FileSystemDeviceDriver`/`FileDescriptor` passed in from `api.ts` satisfy
 * them structurally, and the wiring on that side is already untyped (`any`)
 * through the same dynamic `import()`.
 *
 * Coverage, and why it stops where it does - the shim's `Descriptor`
 * contract requires `getType`/`stat`/`statAt`/`openAt`/`readDirectory` to
 * return synchronously, but every real driver method is `Promise`-based (it
 * calls through to `vscode.workspace.fs`). Those navigation/metadata
 * operations therefore still need data that's already in memory, so this
 * adapter eagerly walks the directory tree once per `getRoot()` call to
 * learn names and types (not content) - a structural snapshot, same cost as
 * the mirroring adapter, but bounded to metadata. Entries created on the
 * host after that walk (by either engine) won't be visible until the
 * capability is reloaded. File size/timestamps are not wired up in this
 * pass (`stat`/`statAt` report zero/unset) for the same reason: fetching
 * them needs `fd_filestat_get`/`path_filestat_get`, whose wasip1 signature
 * writes into a caller-allocated linear-memory struct view that only makes
 * sense inside a real wasi.ts syscall call - not available here.
 *
 * Byte content is the part that's genuinely live: `readViaStream` and
 * `writeViaStream` only need to return a stream object synchronously, and
 * the shim's own stream glue (`readableFromPreview2Input`/
 * `writeToPreview2Output`) already tolerates that object's `blockingRead`/
 * `blockingWriteAndFlush` methods returning a `Promise` instead of a
 * value - the same trick `preview3/index.ts` already relies on for
 * `cli.stdin`. So every read/write actually round-trips to the real driver
 * (hence the same backend wasip1 uses) at call time, rather than against a
 * snapshot.
 *
 * `writeToPreview2Output` does not await `blockingWriteAndFlush`/
 * `blockingFlush` internally, so a write could in principle resolve to the
 * guest before the underlying write has actually landed. This adapter
 * tracks every in-flight write/mutation in `#pending` and drains it in
 * `dispose()`, mirroring the same "drain before exit" pattern
 * `preview3/index.ts`'s `runPreview3Command` already uses for stdout/stderr.
 *
 * Not implemented: symlinks, advisory locking, hard links, rename across
 * adapters, and `read`/`write` (the synchronous Preview 2 Descriptor
 * methods) - Preview 3 guests exercise only `readViaStream`/`writeViaStream`/
 * `appendViaStream`, confirmed by `@bytecodealliance/preview3-shim`'s own
 * `Descriptor` class never calling through to them. Calling any of these
 * throws rather than silently no-opping.
 */

const FILETYPE_DIRECTORY = 3;
const FILETYPE_REGULAR_FILE = 4;
const OFLAGS_DIRECTORY = 1 << 1;
/** Trusted host-side fd, not guest-facing - grant every right wasip1 defines rather than compute the exact subset needed. */
const ALL_RIGHTS = ~0n;
const LOOKUPFLAGS_NONE = 0;
const FDFLAGS_NONE = 0;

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

/** Structural subset of `FileSystemDeviceDriver` (see module doc comment for why this isn't the real imported type). */
export interface DriverLike {
	fd_readdir(fileDescriptor: FdLike): Promise<ReaddirEntryLike[]>;
	fd_pread(fileDescriptor: FdLike, offset: bigint, buffers: Uint8Array[]): Promise<number>;
	fd_pwrite(fileDescriptor: FdLike, offset: bigint, buffers: Uint8Array[]): Promise<number>;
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

function typeTag(type: number): DescriptorType {
	switch (type) {
		case FILETYPE_DIRECTORY: return 'directory';
		case FILETYPE_REGULAR_FILE: return 'regular-file';
		default: return 'unknown';
	}
}

interface TreeNode {
	readonly name: string;
	readonly isDirectory: boolean;
	readonly parentFd: FdLike;
	readonly children?: Map<string, TreeNode>;
	fd?: FdLike;
}

async function walk(driver: DriverLike, fdProvider: FdProviderLike, dirFd: FdLike, parentFd: FdLike, name: string): Promise<TreeNode> {
	const children = new Map<string, TreeNode>();
	const node: TreeNode = { name, isDirectory: true, parentFd, children, fd: dirFd };
	const entries = await driver.fd_readdir(dirFd);
	for (const entry of entries) {
		if (entry.d_name === '.' || entry.d_name === '..') {
			continue;
		}
		if (entry.d_type === FILETYPE_DIRECTORY) {
			const childFd = await driver.path_open(dirFd, LOOKUPFLAGS_NONE, entry.d_name, OFLAGS_DIRECTORY, ALL_RIGHTS, ALL_RIGHTS, FDFLAGS_NONE, fdProvider);
			children.set(entry.d_name, await walk(driver, fdProvider, childFd, dirFd, entry.d_name));
		} else {
			children.set(entry.d_name, { name: entry.d_name, isDirectory: false, parentFd: dirFd });
		}
	}
	return node;
}

export interface DeviceDriverCapability {
	readonly driver: DriverLike;
	readonly fdProvider: FdProviderLike;
	readonly root: TreeNode;
}

/** Eagerly walk `driver`'s directory structure once, ready to hand to `DeviceDriverFilesystemAdapter.getRoot`. */
export async function loadDeviceDriverCapability(driver: DriverLike): Promise<DeviceDriverCapability> {
	const fdProvider = new SimpleFdProvider();
	const rootFd = await driver.fd_create_prestat_fd(fdProvider.next());
	const root = await walk(driver, fdProvider, rootFd, rootFd, '');
	return { driver, fdProvider, root };
}

function notImplemented(operation: string): never {
	throw new Error(`DeviceDriverFilesystemAdapter: ${operation} is not implemented`);
}

const emptyStat: Omit<DescriptorStat, 'type'> = { linkCount: 1n, size: 0n };

class DeviceDriverDescriptor implements BrowserFilesystemDescriptor {

	readonly #driver: DriverLike;
	readonly #fdProvider: FdProviderLike;
	readonly #node: TreeNode;
	readonly #pending: Promise<unknown>[];

	constructor(driver: DriverLike, fdProvider: FdProviderLike, node: TreeNode, pending: Promise<unknown>[]) {
		this.#driver = driver;
		this.#fdProvider = fdProvider;
		this.#node = node;
		this.#pending = pending;
	}

	/** Lazily opens (and caches) the real fd backing this node, for live content access. */
	async #open(): Promise<FdLike> {
		if (this.#node.fd !== undefined) {
			return this.#node.fd;
		}
		const fd = await this.#driver.path_open(this.#node.parentFd, LOOKUPFLAGS_NONE, this.#node.name, 0, ALL_RIGHTS, ALL_RIGHTS, FDFLAGS_NONE, this.#fdProvider);
		this.#node.fd = fd;
		return fd;
	}

	readViaStream(offset: bigint): InputStream {
		let position = offset;
		const driver = this.#driver;
		const open = () => this.#open();
		return {
			async blockingRead(len: bigint): Promise<Uint8Array> {
				const fd = await open();
				const buffer = new Uint8Array(Number(len));
				const read = await driver.fd_pread(fd, position, [buffer]);
				position += BigInt(read);
				if (read === 0) {
					throw { tag: 'closed' };
				}
				return buffer.subarray(0, read);
			}
		} as unknown as InputStream;
	}

	writeViaStream(offset: bigint): OutputStream {
		let position = offset;
		const driver = this.#driver;
		const open = () => this.#open();
		const pending = this.#pending;
		return {
			blockingWriteAndFlush(bytes: Uint8Array): void {
				const write = (async () => {
					const fd = await open();
					const written = await driver.fd_pwrite(fd, position, [bytes]);
					position += BigInt(written);
				})();
				pending.push(write);
			},
			blockingFlush(): void { /* fd_pwrite above already writes through */ }
		} as unknown as OutputStream;
	}

	appendViaStream(): OutputStream {
		return notImplemented('appendViaStream');
	}

	getType(): DescriptorType {
		return typeTag(this.#node.isDirectory ? FILETYPE_DIRECTORY : FILETYPE_REGULAR_FILE);
	}

	stat(): DescriptorStat {
		return { ...emptyStat, type: this.getType() };
	}

	statAt(_pathFlags: PathFlags, path: string): DescriptorStat {
		if (!this.#node.children) {
			throw { tag: 'not-directory' };
		}
		const child = this.#node.children.get(path);
		if (child === undefined) {
			throw { tag: 'no-entry' };
		}
		return { ...emptyStat, type: typeTag(child.isDirectory ? FILETYPE_DIRECTORY : FILETYPE_REGULAR_FILE) };
	}

	readDirectory(): BrowserDirectoryEntryStream {
		if (!this.#node.children) {
			throw { tag: 'not-directory' };
		}
		const iterator = this.#node.children.entries();
		return {
			readDirectoryEntry() {
				const next = iterator.next();
				if (next.done) {
					return undefined;
				}
				const [name, node] = next.value;
				return { name, type: typeTag(node.isDirectory ? FILETYPE_DIRECTORY : FILETYPE_REGULAR_FILE) };
			}
		};
	}

	openAt(_pathFlags: PathFlags, path: string, openFlags: OpenFlags, _flags: DescriptorFlags): BrowserFilesystemDescriptor {
		if (!this.#node.children) {
			throw { tag: 'not-directory' };
		}
		let child = this.#node.children.get(path);
		if (child === undefined) {
			if (!openFlags.create) {
				throw { tag: 'no-entry' };
			}
			child = { name: path, isDirectory: false, parentFd: this.#node.fd! };
			this.#node.children.set(path, child);
		}
		return new DeviceDriverDescriptor(this.#driver, this.#fdProvider, child, this.#pending);
	}

	createDirectoryAt(path: string): void {
		if (!this.#node.children) {
			throw { tag: 'not-directory' };
		}
		this.#pending.push(this.#driver.path_create_directory(this.#node.fd!, path));
		this.#node.children.set(path, { name: path, isDirectory: true, parentFd: this.#node.fd! });
	}

	unlinkFileAt(path: string): void {
		if (!this.#node.children) {
			throw { tag: 'not-directory' };
		}
		this.#pending.push(this.#driver.path_unlink_file(this.#node.fd!, path));
		this.#node.children.delete(path);
	}

	removeDirectoryAt(path: string): void {
		if (!this.#node.children) {
			throw { tag: 'not-directory' };
		}
		this.#pending.push(this.#driver.path_remove_directory(this.#node.fd!, path));
		this.#node.children.delete(path);
	}

	// Metadata-only/no-op passthroughs that don't need live backend state.
	advise(): void { /* no advisory hints to give */ }
	syncData(): void { /* nothing buffered host-side to flush ahead of dispose() */ }
	getFlags(): DescriptorFlags { return {}; }
	setSize(): void { notImplemented('setSize'); }
	setTimes(): void { /* not tracked */ }
	sync(): void { /* nothing buffered host-side to flush ahead of dispose() */ }
	setTimesAt(): void { /* not tracked */ }
	linkAt(): void { notImplemented('linkAt'); }
	renameAt(): void { notImplemented('renameAt'); }
	symlinkAt(): void { notImplemented('symlinkAt'); }
	readlinkAt(): string { return notImplemented('readlinkAt'); }
	isSameObject(other: BrowserFilesystemDescriptor): boolean { return (other as unknown) === (this as unknown); }
	metadataHash(): never { return notImplemented('metadataHash'); }
	metadataHashAt(): never { return notImplemented('metadataHashAt'); }
	read(): never { return notImplemented('read'); }
	write(): never { return notImplemented('write'); }
}

export class DeviceDriverFilesystemAdapter implements BrowserFilesystemAdapter<DeviceDriverCapability> {
	readonly #pending: Promise<unknown>[] = [];

	getRoot(capability: DeviceDriverCapability): BrowserFilesystemDescriptor {
		return new DeviceDriverDescriptor(capability.driver, capability.fdProvider, capability.root, this.#pending);
	}

	/** Waits for every in-flight write/mutation this adapter started. */
	async dispose(): Promise<void> {
		await Promise.all(this.#pending);
	}
}
