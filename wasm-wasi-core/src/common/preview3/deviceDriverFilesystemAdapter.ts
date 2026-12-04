/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import type { BrowserDirectoryEntryStream, BrowserFilesystemDescriptor } from '@bytecodealliance/preview2-shim/filesystem';
import type { DescriptorFlags, DescriptorStat, DescriptorType, NewTimestamp, OpenFlags, PathFlags } from '@bytecodealliance/preview2-shim/interfaces/wasi-filesystem-types';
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
// `Rights.path_open | Rights.fd_readdir | Rights.path_filestat_get` (preview1/wasi.ts), kept as
// raw bits per this file's own rule against importing wasip1 types. Crossing into a mount while
// walking only needs to read its structure, not the full (possibly write-including) inheriting
// mask a read-only or extension-location mount may not actually grant.
const READ_TRAVERSAL_RIGHTS = (1n << 13n) | (1n << 14n) | (1n << 18n);
// `READ_TRAVERSAL_RIGHTS | Rights.fd_read | Rights.fd_seek | Rights.fd_filestat_get`. The
// read-only fallback `ensureFd()` retries with when a parent's inheriting rights (possibly a
// generic virtual-root default, not this specific mount's) are rejected - enough to read and
// traverse, never to write or create, so a read-only or extension-location mount's actual
// content is still reachable without granting rights it never had.
const READ_ONLY_RIGHTS = READ_TRAVERSAL_RIGHTS | (1n << 1n) | (1n << 2n) | (1n << 21n);
const LOOKUPFLAGS_SYMLINK_FOLLOW = 1;
const FDFLAGS_NONE = 0;
const MAX_READ_CHUNK = 1n << 20n;
const WALK_BATCH = 32;

interface FdLike {
	readonly fd: number;
	readonly rights_inheriting?: bigint;
	readonly deviceId?: bigint;
}

/** The real VS Code driver rejects `path_open` for rights its descriptors weren't granted, so a
 * child fd must request a subset of its parent's inheriting rights rather than `ALL_RIGHTS`. */
function inheritingRights(parentFd: FdLike): bigint {
	return parentFd.rights_inheriting ?? ALL_RIGHTS;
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
	fd_filestat_get(fileDescriptor: FdLike, result: FilestatLike): Promise<void>;
	fd_filestat_set_size(fileDescriptor: FdLike, size: bigint): Promise<void>;
	path_filestat_get(fileDescriptor: FdLike, flags: number, path: string, result: FilestatLike): Promise<void>;
	path_open(fileDescriptor: FdLike, dirflags: number, path: string, oflags: number, fs_rights_base: bigint, fs_rights_inheriting: bigint, fdflags: number, fdProvider: FdProviderLike): Promise<FdLike>;
	path_create_directory(fileDescriptor: FdLike, path: string): Promise<void>;
	path_unlink_file(fileDescriptor: FdLike, path: string): Promise<void>;
	path_remove_directory(fileDescriptor: FdLike, path: string): Promise<void>;
	path_rename(fileDescriptor: FdLike, oldPath: string, newFileDescriptor: FdLike, newPath: string): Promise<void>;
	fd_create_prestat_fd(fd: number): Promise<FdLike>;
}

class SimpleFdProvider implements FdProviderLike {
	#counter = 3;
	next(): number {
		return this.#counter++;
	}
}

/** A Preview 2 filesystem `error-code`, a plain string enum - unlike a stream error, which is
 * the tagged `{ tag: 'closed' }` object thrown directly where a stream signals EOF. */
function fsError(tag: string): never {
	throw tag;
}

function unsupported(): never {
	return fsError('unsupported');
}

// wasip1 `Errno` values (preview1/wasi.ts) a `walk()` failure (a real driver throws a
// `WasiError`, not a filesystem error-code string) is plausibly tagged with, kept as raw
// numbers per this file's own rule against importing wasip1 types - see the top-of-file
// comment. Rethrowing a `WasiError` (or any other non-error-code value) as-is to the guest can
// trap the component instead of reporting a normal filesystem failure; anything unrecognized
// falls back to `'io'`.
const ERRNO_TO_FS_ERROR: Record<number, string> = {
	2: 'access', // acces
	8: 'bad-descriptor', // badf
	20: 'exist',
	28: 'invalid', // inval
	29: 'io',
	31: 'is-directory', // isdir
	44: 'no-entry', // noent
	52: 'unsupported', // nosys
	54: 'not-directory', // notdir
	55: 'not-empty', // notempty
	63: 'not-permitted', // perm
	75: 'cross-device' // xdev
};

/** Translates a caught driver error (a wasip1 `WasiError`, or anything else a `DriverLike`
 * might throw) into a valid Preview 2 filesystem `error-code` string, instead of exposing it
 * to the guest unchanged. */
function translateDriverError(error: unknown): never {
	if (typeof error === 'string') {
		return fsError(error);
	}
	if (typeof error === 'object' && error !== null && 'errno' in error && typeof (error as { errno: unknown }).errno === 'number') {
		return fsError(ERRNO_TO_FS_ERROR[(error as { errno: number }).errno] ?? 'io');
	}
	return fsError('io');
}

function typeTag(isDirectory: boolean): DescriptorType {
	return isDirectory ? 'directory' : 'regular-file';
}

function newFilestat(): FilestatLike {
	return { dev: 0n, ino: 0n, filetype: 0, nlink: 0n, size: 0n, atim: 0n, mtim: 0n, ctim: 0n };
}

interface TreeNode {
	// Mutable: `renameAt` moves a node to a new parent/name without re-walking the tree.
	name: string;
	parent?: TreeNode;
	readonly isDirectory: boolean;
	readonly children?: Map<string, TreeNode>;
	size: bigint;
	mtimeNs?: bigint;
	/** The driver that actually owns this node, captured once while walking (directories: the
	 * `path_open` crossing into them; files: inherited from their parent). `renameAt` compares
	 * this synchronously, before touching the tree, to reject a cross-mount rename the same way
	 * a real cross-device rename would be - mounts within one `RootFileSystem` share a session,
	 * so session identity alone can't tell them apart. */
	deviceId?: bigint;
	fd?: FdLike;
	opening?: Promise<FdLike>;
	created?: Promise<unknown>;
	/** Set by `renameAt` when this node wasn't open yet: the queued host `path_rename` call,
	 * so a later first-time `ensureFd` waits for the rename to actually happen on the host
	 * before opening the node under its new (already guest-visible) name - otherwise that
	 * open could run first and fail with `no-entry`. */
	renamed?: Promise<unknown>;
	/** Set when `walk()` couldn't inspect this entry itself (permission error, dangling
	 * symlink, ...). Accessing the entry rethrows this instead of silently working with
	 * incomplete data or having taken down the whole capability load. */
	error?: unknown;
}

async function walk(driver: DriverLike, fdProvider: FdProviderLike, dirFd: FdLike, node: TreeNode): Promise<void> {
	const entries = (await driver.fd_readdir(dirFd)).filter(entry => entry.d_name !== '.' && entry.d_name !== '..');
	for (let i = 0; i < entries.length; i += WALK_BATCH) {
		await Promise.all(entries.slice(i, i + WALK_BATCH).map(async entry => {
			const isDirectory = entry.d_type === FILETYPE_DIRECTORY;
			const child: TreeNode = { name: entry.d_name, isDirectory, parent: node, size: 0n, ...(isDirectory ? { children: new Map() } : {}) };
			node.children!.set(entry.d_name, child);
			try {
				if (isDirectory) {
					const rights = inheritingRights(dirFd) & READ_TRAVERSAL_RIGHTS;
					const childFd = await driver.path_open(dirFd, 0, entry.d_name, OFLAGS_DIRECTORY, rights, rights, FDFLAGS_NONE, fdProvider);
					// A file can't live on a different device than its own directory, so only
					// directories (which can be mount points) need the real, possibly-different
					// `deviceId` `path_open` just resolved onto.
					child.deviceId = childFd.deviceId ?? node.deviceId;
					try {
						await walk(driver, fdProvider, childFd, child);
					} finally {
						await driver.fd_close(childFd);
					}
				} else {
					child.deviceId = node.deviceId;
					const stat = newFilestat();
					await driver.path_filestat_get(dirFd, LOOKUPFLAGS_SYMLINK_FOLLOW, entry.d_name, stat);
					child.size = stat.size;
					child.mtimeNs = stat.mtim;
				}
			} catch (error) {
				// One unreadable descendant or dangling symlink must not fail the whole
				// mount's capability load; only a guest access to this entry sees the error.
				child.error = error;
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
	const root: TreeNode = { name: '', isDirectory: true, children: new Map(), size: 0n, fd: rootFd, deviceId: rootFd.deviceId };
	await walk(driver, fdProvider, rootFd, root);
	return { driver, fdProvider, root };
}

/** Per-capability state shared by every descriptor the adapter hands out. */
class Session {
	readonly driver: DriverLike;
	readonly fdProvider: FdProviderLike;
	readonly root: TreeNode;
	readonly errors: unknown[] = [];
	// Tracks nodes, not fds: closing must also clear `node.fd`/`node.opening`, since the
	// capability's tree outlives this session when the same capability is reused by a
	// later one (see `finish()`).
	readonly #opened: TreeNode[] = [];
	#chain: Promise<void> = Promise.resolve();
	#failed = false;

	constructor(capability: DeviceDriverCapability) {
		this.driver = capability.driver;
		this.fdProvider = capability.fdProvider;
		this.root = capability.root;
		// The root descriptor is never added to `#opened`: `fd_create_prestat_fd` hands out
		// the driver's permanent root reference without incrementing any refcount for it (see
		// e.g. `vscodeFileSystemDriver.ts`'s root node, which starts at `refs: 1` and is never
		// bumped for a prestat), so closing it here would decrement a reference this session
		// never acquired, and break a second capability/disposal for the same underlying root.
	}

	/** Runs `operation` after all previously queued mutations - but never after one of them has
	 * already failed: a queued write failing (e.g. disk full) must stop a dependent mutation
	 * queued right after it (e.g. the source deletion of a cross-mount `mv`'s copy-then-delete
	 * fallback) from running as if nothing happened. */
	enqueue<T>(operation: () => Promise<T>): Promise<T> {
		const result = this.#chain.then(operation);
		this.#chain = result.then(() => undefined, error => {
			if (!this.#failed) {
				this.#failed = true;
				this.errors.push(error);
			}
			throw error;
		});
		// `.catch()` doesn't change `#chain`'s own rejected state (a later `enqueue()` still
		// sees it rejected and skips `operation`) - it only attaches a handler so Node doesn't
		// report an unhandled rejection if nothing else observes `#chain` before `finish()`
		// gets around to awaiting it.
		this.#chain.catch(() => undefined);
		result.catch(() => undefined);
		return result;
	}

	ensureFd(node: TreeNode): Promise<FdLike> {
		if (node.error !== undefined) {
			try {
				translateDriverError(node.error);
			} catch (error) {
				return Promise.reject(error);
			}
		}
		if (node.fd !== undefined) {
			return Promise.resolve(node.fd);
		}
		if (node.opening === undefined) {
			// Captured synchronously, before any `await` below: `ensureFd` itself awaits the
			// parent before opening, so a rename queued right after this call (but before that
			// await settles) would otherwise mutate `node`'s own name/parent out from under
			// the open already in flight, pointing it at the destination name before the host
			// rename has actually run.
			const parent = node.parent!;
			const name = node.name;
			const oflags = node.isDirectory ? OFLAGS_DIRECTORY : 0;
			// Also captured synchronously, for the same reason: a rename submitted after this
			// call but before this IIFE actually reaches this line must not become something
			// this already-in-flight open suddenly starts waiting on - that dependency has to
			// be decided by what was already queued at the moment this call happened, or an
			// operation submitted *before* a rename could end up waiting on that same rename
			// (queued strictly after it), deadlocking both on one FIFO chain.
			const renamed = node.renamed;
			node.opening = (async () => {
				if (node.created !== undefined) {
					await node.created;
				}
				if (renamed !== undefined) {
					await renamed;
				}
				if (node.fd !== undefined) {
					return node.fd;
				}
				const parentFd = await this.ensureFd(parent);
				const rights = inheritingRights(parentFd);
				try {
					const fd = await this.driver.path_open(parentFd, 0, name, oflags, rights, rights, FDFLAGS_NONE, this.fdProvider);
					node.fd = fd;
					this.#opened.push(node);
					return fd;
				} catch (error) {
					// `rights` is the parent's own granted mask, which can still exceed what
					// the actual destination mount grants when crossing into it from a generic
					// virtual root (e.g. a read-only workspace or an extension-location mount).
					// Retry read-only so reads still work; a genuine write against a read-only
					// mount still correctly fails, now or on a later use of this same fd.
					const readOnly = rights & READ_ONLY_RIGHTS;
					if (readOnly === rights) {
						throw error;
					}
					const fd = await this.driver.path_open(parentFd, 0, name, oflags, readOnly, readOnly, FDFLAGS_NONE, this.fdProvider);
					node.fd = fd;
					this.#opened.push(node);
					return fd;
				}
			})();
		}
		return node.opening;
	}

	adoptFd(node: TreeNode, fd: FdLike): void {
		node.fd = fd;
		this.#opened.push(node);
	}

	/** Forgets `node`'s already-open fd, if it has one, synchronously - so that any operation
	 * the guest issues right after `renameAt` (possibly before the rename's own queued host call
	 * has even run) reopens it fresh instead of reusing a descriptor the rename is about to
	 * orphan. Returns the forgotten fd, if any, for the caller to close once the rename has
	 * actually happened on the host (closing it any earlier could race the host rename's own
	 * read of the node it's moving). */
	detachFd(node: TreeNode): FdLike | undefined {
		const fd = node.fd;
		if (fd === undefined) {
			return undefined;
		}
		node.fd = undefined;
		node.opening = undefined;
		const index = this.#opened.indexOf(node);
		if (index !== -1) {
			this.#opened.splice(index, 1);
		}
		return fd;
	}

	async finish(): Promise<void> {
		try {
			await this.#chain;
		} catch {
			// Already recorded in `this.errors` by `enqueue()`; still close whatever got
			// opened below regardless of a mutation having failed partway through.
		}
		for (const node of this.#opened.splice(0)) {
			try {
				await this.driver.fd_close(node.fd!);
			} catch (error) {
				this.errors.push(error);
			} finally {
				// Clear the cache on the shared tree node too: a later session reusing the
				// same capability must reopen fresh fds rather than reuse ones this session
				// just closed.
				node.fd = undefined;
				node.opening = undefined;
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

/**
 * Walks `segments` from `start`, the way `resolveNode`/`resolveParent` do, but never lets a
 * `..` climb above `start` itself - tracked as a depth counter, not by comparing node
 * identity, since a path can legitimately descend and return to `start` by name along the
 * way. Every node in this adapter's tree is reachable from every other through `.parent`
 * (the whole mounted tree is one interconnected structure, crossing mount boundaries too), so
 * without this a descriptor opened for one subdirectory could use `../` to read or delete
 * anything elsewhere in the tree - the capability boundary the upstream in-memory shim
 * enforces the same way.
 */
function resolveSteps(start: TreeNode, segments: string[]): TreeNode {
	let node = start;
	let depth = 0;
	for (const segment of segments) {
		if (segment === '..') {
			if (depth === 0) {
				throw fsError('not-permitted');
			}
			node = node.parent!;
			depth--;
		} else {
			if (node.children === undefined) {
				throw fsError('not-directory');
			}
			const child = node.children.get(segment);
			if (child === undefined) {
				throw fsError('no-entry');
			}
			node = child;
			depth++;
		}
	}
	return node;
}

/** Synchronously detaches every already-open fd in `node`'s own subtree (itself and,
 * recursively, its children) - see `Session.detachFd`. Collects the detached fds instead of
 * closing them directly, since they must only actually close once the host rename that made
 * them stale has itself completed. */
function detachSubtreeFds(session: Session, node: TreeNode, detached: FdLike[]): void {
	const fd = session.detachFd(node);
	if (fd !== undefined) {
		detached.push(fd);
	}
	if (node.children !== undefined) {
		for (const child of node.children.values()) {
			detachSubtreeFds(session, child, detached);
		}
	}
}

function resolveNode(start: TreeNode, path: string): TreeNode {
	return resolveSteps(start, splitPath(path));
}

/** Resolves all but the last segment. `name` is `undefined` when `path` names `start` itself. */
function resolveParent(start: TreeNode, path: string): { parent: TreeNode; name: string | undefined } {
	const segments = splitPath(path);
	const name = segments.pop();
	if (name === '..') {
		return { parent: resolveSteps(start, segments.concat(name)), name: undefined };
	}
	const parent = resolveSteps(start, segments);
	if (parent.children === undefined) {
		throw fsError('not-directory');
	}
	return { parent, name };
}

/** Every requested flag defaults to granted: `openAt`'s own `flags` argument is the only place
 * a descriptor's access mode is actually restricted, so a descriptor built any other way (the
 * capability's root, re-opening a node by internal path navigation, ...) keeps full access,
 * the same default `InMemoryFilesystemAdapter` itself always reports. */
const FULL_ACCESS: DescriptorFlags = { read: true, write: true, mutateDirectory: true };

class DeviceDriverDescriptor implements BrowserFilesystemDescriptor {

	readonly #session: Session;
	readonly #node: TreeNode;
	readonly #flags: DescriptorFlags;

	constructor(session: Session, node: TreeNode, flags: DescriptorFlags = FULL_ACCESS) {
		this.#session = session;
		this.#node = node;
		this.#flags = flags;
	}

	/** `nextOffset` is `'append'` for `appendViaStream`, which must re-read the real end of
	 * file for every write - `node.size` is only a snapshot and another writer (a Preview 1
	 * process, VS Code itself, ...) can have extended the file since it was taken (or since
	 * this stream's previous write). */
	#writeStream(node: TreeNode, nextOffset: ((length: bigint) => bigint) | 'append'): OutputStream {
		const session = this.#session;
		return {
			blockingWriteAndFlush(bytes: Uint8Array): void {
				const length = BigInt(bytes.length);
				// Copy now: the caller may reuse `bytes` before the queued write runs.
				const copy = bytes.slice();
				// Resolve the fd now, synchronously: a rename queued after this write (but
				// before it runs) mutates `node`'s name/parent immediately, so starting the
				// open later would target the renamed path before the host rename has run.
				const fd = session.ensureFd(node);
				if (nextOffset === 'append') {
					// The real offset isn't known until the write actually runs - resolved
					// live below - so `node.size` (a stat()-visible estimate) isn't bumped
					// until then either.
					void session.enqueue(async () => {
						const resolvedFd = await fd;
						const stat = newFilestat();
						await session.driver.fd_filestat_get(resolvedFd, stat);
						const offset = stat.size;
						if (offset + length > node.size) {
							node.size = offset + length;
						}
						await session.driver.fd_pwrite(resolvedFd, offset, [copy]);
					});
					return;
				}
				const offset = nextOffset(length);
				if (offset + length > node.size) {
					node.size = offset + length;
				}
				void session.enqueue(async () => {
					await session.driver.fd_pwrite(await fd, offset, [copy]);
				});
			},
			blockingFlush(): void { /* writes are already queued on the shared session chain */ }
		} as unknown as OutputStream;
	}

	readViaStream(offset: bigint): InputStream {
		if (!this.#flags.read) {
			throw fsError('not-permitted');
		}
		let position = offset;
		const session = this.#session;
		const node = this.#node;
		return {
			async blockingRead(len: bigint): Promise<Uint8Array> {
				// Wait for writes/mutations queued before this read so it sees their effect.
				await session.enqueue(async () => {});
				const fd = await session.ensureFd(node);
				const buffer = new Uint8Array(Number(len > MAX_READ_CHUNK ? MAX_READ_CHUNK : len));
				const read = await session.driver.fd_pread(fd, position, [buffer]);
				position += BigInt(read);
				if (read === 0) {
					throw { tag: 'closed' };
				}
				return buffer.subarray(0, read);
			}
		} as unknown as InputStream;
	}

	writeViaStream(offset: bigint): OutputStream {
		if (!this.#flags.write) {
			throw fsError('not-permitted');
		}
		let position = offset;
		return this.#writeStream(this.#node, length => {
			const at = position;
			position += length;
			return at;
		});
	}

	appendViaStream(): OutputStream {
		if (!this.#flags.write) {
			throw fsError('not-permitted');
		}
		return this.#writeStream(this.#node, 'append');
	}

	getType(): DescriptorType {
		return typeTag(this.#node.isDirectory);
	}

	#statOf(node: TreeNode): DescriptorStat {
		if (node.error !== undefined) {
			translateDriverError(node.error);
		}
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

	openAt(_pathFlags: PathFlags, path: string, openFlags: OpenFlags, flags: DescriptorFlags): BrowserFilesystemDescriptor {
		const { parent, name } = resolveParent(this.#node, path);
		if (name === undefined) {
			if (openFlags.create) {
				throw fsError('exist');
			}
			return this.#openExisting(parent, openFlags, flags);
		}
		const existing = parent.children!.get(name);
		if (existing !== undefined) {
			if (openFlags.create && openFlags.exclusive) {
				throw fsError('exist');
			}
			return this.#openExisting(existing, openFlags, flags);
		}
		if (!openFlags.create) {
			throw fsError('no-entry');
		}
		if (openFlags.directory) {
			throw fsError('invalid');
		}
		// Creating a new entry is a directory mutation: "operations ... which would create ...
		// filesystem objects ... shall fail with error-code::read-only" without mutateDirectory.
		if (!this.#flags.mutateDirectory) {
			throw fsError('read-only');
		}
		const session = this.#session;
		const child: TreeNode = { name, isDirectory: false, parent, size: 0n, deviceId: parent.deviceId };
		parent.children!.set(name, child);
		const exclusive = openFlags.exclusive === true;
		// See createDirectoryAt: resolved now, not inside the queued callback, so a mutation
		// queued against `parent` later (e.g. a rename affecting it) can't become something
		// this earlier-queued creation ends up waiting on.
		const parentFd = session.ensureFd(parent);
		child.created = session.enqueue(async () => {
			const resolvedParentFd = await parentFd;
			const rights = inheritingRights(resolvedParentFd);
			const fd = await session.driver.path_open(resolvedParentFd, 0, name, OFLAGS_CREAT | (exclusive ? OFLAGS_EXCL : 0), rights, rights, FDFLAGS_NONE, session.fdProvider);
			session.adoptFd(child, fd);
		});
		return new DeviceDriverDescriptor(session, child, flags);
	}

	#openExisting(node: TreeNode, openFlags: OpenFlags, flags: DescriptorFlags): BrowserFilesystemDescriptor {
		if (openFlags.directory && !node.isDirectory) {
			throw fsError('not-directory');
		}
		if (openFlags.truncate) {
			if (node.isDirectory) {
				throw fsError('is-directory');
			}
			if (!flags.write) {
				throw fsError('not-permitted');
			}
			this.#truncate(node, 0n);
		}
		return new DeviceDriverDescriptor(this.#session, node, flags);
	}

	#truncate(node: TreeNode, size: bigint): void {
		const session = this.#session;
		node.size = size;
		// See `blockingWriteAndFlush`: resolve the fd now, before a later queued rename
		// can change `node`'s identity out from under this truncate.
		const fd = session.ensureFd(node);
		void session.enqueue(async () => {
			await session.driver.fd_filestat_set_size(await fd, size);
		});
	}

	createDirectoryAt(path: string): void {
		if (!this.#flags.mutateDirectory) {
			throw fsError('read-only');
		}
		const { parent, name } = resolveParent(this.#node, path);
		if (name === undefined || parent.children!.has(name)) {
			throw fsError('exist');
		}
		const session = this.#session;
		const child: TreeNode = { name, isDirectory: true, parent, children: new Map(), size: 0n, deviceId: parent.deviceId };
		parent.children!.set(name, child);
		// Resolved now, synchronously, not lazily inside the queued callback below: a mutation
		// queued against `parent` later (e.g. a rename affecting `parent`) must not become
		// something *this* already-queued mutation ends up waiting on - that would deadlock,
		// since this one is strictly earlier in the same FIFO chain and so can't let the later
		// one finish first (see `ensureFd`'s own synchronous capture of `renamed`, same reason).
		const parentFd = session.ensureFd(parent);
		child.created = session.enqueue(async () => {
			await session.driver.path_create_directory(await parentFd, name);
		});
	}

	unlinkFileAt(path: string): void {
		if (!this.#flags.mutateDirectory) {
			throw fsError('read-only');
		}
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
		// See createDirectoryAt: resolved now, not inside the queued callback.
		const parentFd = session.ensureFd(parent);
		void session.enqueue(async () => {
			await session.driver.path_unlink_file(await parentFd, name);
		});
	}

	removeDirectoryAt(path: string): void {
		if (!this.#flags.mutateDirectory) {
			throw fsError('read-only');
		}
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
		// See createDirectoryAt: resolved now, not inside the queued callback.
		const parentFd = session.ensureFd(parent);
		void session.enqueue(async () => {
			await session.driver.path_remove_directory(await parentFd, name);
		});
	}

	setSize(size: bigint): void {
		if (this.#node.isDirectory) {
			throw fsError('is-directory');
		}
		if (!this.#flags.write) {
			throw fsError('not-permitted');
		}
		this.#truncate(this.#node, size);
	}

	advise(): void { /* no hints to give */ }
	syncData(): void { /* writes are not buffered by the adapter */ }
	getFlags(): DescriptorFlags { return this.#flags; }

	/** Neither this adapter nor any of the real backing drivers (vscodeFileSystemDriver, ...)
	 * can actually persist a file's timestamps - only reading them is supported. Setting to
	 * 'now' is approximated against this adapter's own cached mtime, close enough for the
	 * common `touch` case; an explicit timestamp value genuinely can't be honored, so that's
	 * reported as unsupported instead of silently doing nothing (which would make `touch`
	 * look like it updated an existing file's metadata when it didn't). */
	#setTimesOf(node: TreeNode, dataAccessTimestamp: NewTimestamp, dataModificationTimestamp: NewTimestamp): void {
		if (dataAccessTimestamp.tag === 'timestamp' || dataModificationTimestamp.tag === 'timestamp') {
			unsupported();
		}
		if (dataModificationTimestamp.tag === 'now') {
			node.mtimeNs = BigInt(Date.now()) * 1_000_000n;
		}
	}

	setTimes(dataAccessTimestamp: NewTimestamp, dataModificationTimestamp: NewTimestamp): void {
		if (!this.#flags.write) {
			throw fsError('not-permitted');
		}
		this.#setTimesOf(this.#node, dataAccessTimestamp, dataModificationTimestamp);
	}

	sync(): void { /* writes are not buffered by the adapter */ }

	setTimesAt(_pathFlags: PathFlags, path: string, dataAccessTimestamp: NewTimestamp, dataModificationTimestamp: NewTimestamp): void {
		if (!this.#flags.mutateDirectory) {
			throw fsError('read-only');
		}
		this.#setTimesOf(resolveNode(this.#node, path), dataAccessTimestamp, dataModificationTimestamp);
	}

	linkAt(): void { unsupported(); }

	renameAt(oldPath: string, newDescriptor: BrowserFilesystemDescriptor, newPath: string): void {
		if (!(newDescriptor instanceof DeviceDriverDescriptor) || newDescriptor.#session !== this.#session) {
			// Not one driver operation across two sessions/filesystems; let the caller (`mv`)
			// fall back to copy-then-delete, the way a real cross-device rename would.
			throw fsError('cross-device');
		}
		// Removing the entry from its old parent, and adding it to its new one, are each a
		// directory mutation in their own right - both sides need mutateDirectory.
		if (!this.#flags.mutateDirectory || !newDescriptor.#flags.mutateDirectory) {
			throw fsError('read-only');
		}
		const { parent: oldParent, name: oldName } = resolveParent(this.#node, oldPath);
		if (oldName === undefined || oldParent.children === undefined) {
			throw fsError('no-entry');
		}
		const movedNode = oldParent.children.get(oldName);
		if (movedNode === undefined) {
			throw fsError('no-entry');
		}
		const { parent: newParent, name: newName } = resolveParent(newDescriptor.#node, newPath);
		if (newName === undefined || newParent.children === undefined) {
			throw fsError('exist');
		}
		const existingTarget = newParent.children.get(newName);
		if (existingTarget === movedNode) {
			// Renaming onto itself (same name, same parent): a no-op, not a conflict - the
			// upstream in-memory adapter's own tests expect this to succeed.
			return;
		}
		if (existingTarget !== undefined) {
			// A real rename(2) replaces a *compatible* existing target instead of always
			// failing: a directory can only replace another empty directory, a file can only
			// replace another file.
			if (movedNode.isDirectory !== existingTarget.isDirectory) {
				throw fsError(movedNode.isDirectory ? 'not-directory' : 'is-directory');
			}
			if (existingTarget.isDirectory && existingTarget.children!.size > 0) {
				throw fsError('not-empty');
			}
		}
		// Mounts within one `RootFileSystem` share this session, so the session check above
		// doesn't catch a rename between two of them; the owning `deviceId`, retained per node
		// while walking, does. Checked before any mutation, so the guest can still fall back
		// to copy-then-delete instead of racing a tree already left half-moved.
		if (oldParent.deviceId !== newParent.deviceId) {
			throw fsError('cross-device');
		}
		// Moving a directory into itself or one of its own descendants would otherwise make
		// it its own ancestor - detaching it from the tree and sending `ensureFd` into an
		// infinite parent-chain loop.
		for (let ancestor: TreeNode | undefined = newParent; ancestor !== undefined; ancestor = ancestor.parent) {
			if (ancestor === movedNode) {
				throw fsError('invalid');
			}
		}
		const session = this.#session;
		// Resolved now, synchronously, not lazily inside the queued callback below - see
		// createDirectoryAt for why: a mutation queued earlier against either parent must
		// never end up waiting on this rename, which is queued after it.
		const oldParentFd = session.ensureFd(oldParent);
		const newParentFd = session.ensureFd(newParent);
		oldParent.children.delete(oldName);
		movedNode.name = newName;
		movedNode.parent = newParent;
		newParent.children.set(newName, movedNode);
		// Detached synchronously, right here - not inside the queued callback below: the driver
		// only relinks `movedNode` itself, orphaning any fd already open against it or a
		// descendant (e.g. a file read earlier in the same invocation), so an operation the
		// guest issues right after this call (before the rename below has even run) must not
		// reuse one of those via `ensureFd`'s own synchronous fast path - it needs to reopen
		// fresh against the new, already-updated parent chain instead. The detached fds
		// themselves can only be closed once the rename has actually happened on the host.
		const detached: FdLike[] = [];
		detachSubtreeFds(session, movedNode, detached);
		movedNode.renamed = session.enqueue(async () => {
			await session.driver.path_rename(await oldParentFd, oldName, await newParentFd, newName);
			await Promise.all(detached.map(fd => session.driver.fd_close(fd)));
		});
	}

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
