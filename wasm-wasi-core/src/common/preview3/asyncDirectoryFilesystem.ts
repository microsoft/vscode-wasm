import { InMemoryFilesystemAdapter } from '@bytecodealliance/preview2-shim/filesystem';
import type { BrowserFilesystemDescriptor, FileData, FileDataEntry } from '@bytecodealliance/preview2-shim/filesystem';
import type { BrowserFilesystemAdapter } from '@bytecodealliance/preview3-shim/filesystem';

export interface AsyncDirectoryEntry {
	name: string;
	isDirectory: boolean;
}

/**
 * A directory a host (OPFS, VS Code's workspace fs, ...) can list, read
 * and write asynchronously.
 *
 * `AsyncDirectoryFilesystemAdapter` mirrors a whole subtree rooted at one
 * of these into memory once, then persists it back on `dispose()`.
 */
export interface AsyncDirectoryHandle {
	list(): Promise<AsyncDirectoryEntry[]>;
	getDirectory(name: string): AsyncDirectoryHandle;
	readFile(name: string): Promise<Uint8Array>;
	writeFile(name: string, content: Uint8Array): Promise<void>;
	/** Idempotent: returns the existing directory if `name` already exists. */
	getOrCreateDirectory(name: string): Promise<AsyncDirectoryHandle>;
	remove(name: string, options: { recursive: boolean }): Promise<void>;
}

type SnapshotEntry = { readonly dir: SnapshotDir } | { readonly hash: number; readonly length: number };
type SnapshotDir = Map<string, SnapshotEntry>;

export interface AsyncDirectoryCapability {
	handle: AsyncDirectoryHandle;
	data: FileData;
	/** What was read from the host, so `flush` writes back only what the guest changed. */
	snapshot: SnapshotDir;
}

function fingerprint(bytes: Uint8Array): { hash: number; length: number } {
	let hash = 0x811c9dc5;
	for (let i = 0; i < bytes.length; i++) {
		hash = Math.imul(hash ^ bytes[i], 0x01000193) >>> 0;
	}
	return { hash, length: bytes.length };
}

const MAX_CONCURRENT_READS = 32;
let activeReads = 0;
const readWaiters: (() => void)[] = [];

async function limitedReadFile(handle: AsyncDirectoryHandle, name: string): Promise<Uint8Array> {
	while (activeReads >= MAX_CONCURRENT_READS) {
		await new Promise<void>(resolve => readWaiters.push(resolve));
	}
	activeReads++;
	try {
		return await handle.readFile(name);
	} finally {
		activeReads--;
		readWaiters.shift()?.();
	}
}

function toBytes(source: string | Uint8Array | undefined): Uint8Array {
	if (source === undefined) {
		return new Uint8Array();
	}
	return typeof source === 'string' ? new TextEncoder().encode(source) : source;
}

/**
 * A purely in-memory `AsyncDirectoryHandle`, for mounts that don't need to
 * persist past one component invocation (e.g. a `/tmp` scratch mount).
 */
export class InMemoryDirectoryHandle implements AsyncDirectoryHandle {
	private readonly files = new Map<string, Uint8Array>();
	private readonly directories = new Map<string, InMemoryDirectoryHandle>();

	async list(): Promise<AsyncDirectoryEntry[]> {
		return [
			...[...this.files.keys()].map(name => ({ name, isDirectory: false })),
			...[...this.directories.keys()].map(name => ({ name, isDirectory: true }))
		];
	}

	getDirectory(name: string): InMemoryDirectoryHandle {
		const directory = this.directories.get(name);
		if (directory === undefined) {
			throw new Error(`No such directory: ${name}`);
		}
		return directory;
	}

	async readFile(name: string): Promise<Uint8Array> {
		const file = this.files.get(name);
		if (file === undefined) {
			throw new Error(`No such file: ${name}`);
		}
		return file;
	}

	async writeFile(name: string, content: Uint8Array): Promise<void> {
		this.files.set(name, content.slice());
	}

	async getOrCreateDirectory(name: string): Promise<InMemoryDirectoryHandle> {
		let directory = this.directories.get(name);
		if (directory === undefined) {
			directory = new InMemoryDirectoryHandle();
			this.directories.set(name, directory);
		}
		return directory;
	}

	async remove(name: string, options: { recursive: boolean }): Promise<void> {
		const directory = this.directories.get(name);
		if (directory !== undefined && !options.recursive && (directory.files.size > 0 || directory.directories.size > 0)) {
			throw new Error(`Directory not empty: ${name}`);
		}
		this.files.delete(name);
		this.directories.delete(name);
	}
}

/** Load a host directory into an in-memory tree, ready to hand to `AsyncDirectoryFilesystemAdapter.getRoot`. */
export async function loadAsyncDirectoryCapability(handle: AsyncDirectoryHandle): Promise<AsyncDirectoryCapability> {
	const { dir, snapshot } = await readEntries(handle);
	return { handle, data: { dir }, snapshot };
}

async function readEntries(handle: AsyncDirectoryHandle): Promise<{ dir: Record<string, FileDataEntry>; snapshot: SnapshotDir }> {
	const dir: Record<string, FileDataEntry> = {};
	const snapshot: SnapshotDir = new Map();
	const entries = await handle.list();
	const loaded = await Promise.all(entries.map(async entry => {
		if (entry.isDirectory) {
			const child = await readEntries(handle.getDirectory(entry.name));
			return { name: entry.name, data: { dir: child.dir } as FileDataEntry, snap: { dir: child.snapshot } as SnapshotEntry };
		}
		let bytes: Uint8Array;
		try {
			bytes = await limitedReadFile(handle, entry.name);
		} catch {
			// Unreadable files are hidden from the guest and left untouched on the host.
			return undefined;
		}
		return { name: entry.name, data: { source: bytes } as FileDataEntry, snap: fingerprint(bytes) as SnapshotEntry };
	}));
	for (const item of loaded) {
		if (item === undefined) {
			continue;
		}
		const { name, data, snap } = item;
		dir[name] = data;
		snapshot.set(name, snap);
	}
	return { dir, snapshot };
}

/**
 * Persist the changes made to an in-memory tree back to a host directory.
 *
 * Only entries that were loaded and have since been removed are deleted, and only
 * new or modified files are written. Host entries the tree never contained
 * (created by another writer, or filtered out on load) are left alone.
 */
export async function writeAsyncDirectoryTree(handle: AsyncDirectoryHandle, data: FileData, snapshot: SnapshotDir = new Map()): Promise<void> {
	await writeEntries(handle, data.dir ?? {}, snapshot);
}

async function writeEntries(handle: AsyncDirectoryHandle, dir: Record<string, FileDataEntry>, snapshot: SnapshotDir): Promise<void> {
	for (const name of snapshot.keys()) {
		if (!(name in dir)) {
			await handle.remove(name, { recursive: true });
		}
	}
	for (const [name, entry] of Object.entries(dir)) {
		if (entry.symlink !== undefined) {
			// Not representable through the generic async directory handle.
			continue;
		}
		const previous = snapshot.get(name);
		if (entry.dir) {
			const previousDir = previous !== undefined && 'dir' in previous ? previous.dir : undefined;
			if (previous !== undefined && previousDir === undefined) {
				await handle.remove(name, { recursive: false });
			}
			await writeEntries(await handle.getOrCreateDirectory(name), entry.dir, previousDir ?? new Map());
			continue;
		}
		const bytes = toBytes(entry.source);
		if (previous !== undefined && 'hash' in previous) {
			const { hash, length } = fingerprint(bytes);
			if (previous.hash === hash && previous.length === length) {
				continue;
			}
		} else if (previous !== undefined) {
			await handle.remove(name, { recursive: true });
		}
		await handle.writeFile(name, bytes);
	}
}

/**
 * Browser filesystem adapter backed by an asynchronous host directory (OPFS,
 * VS Code's workspace fs, ...), for hosts `@bytecodealliance/preview2-shim`
 * and `@bytecodealliance/preview3-shim` don't ship an adapter for directly.
 *
 * Guest-facing `Descriptor` operations run synchronously against `InMemoryFilesystemAdapter`.
 * Only the initial load and `dispose()` reach the host, where only changed files are written.
 * This suits one-shot commands, each with its own import scope disposed at exit.
 *
 * Symlinks and advisory locking are not supported, since most async
 * directory hosts (including VS Code's workspace fs) don't expose either.
 */
export class AsyncDirectoryFilesystemAdapter implements BrowserFilesystemAdapter<AsyncDirectoryCapability> {
	readonly #inMemory = new InMemoryFilesystemAdapter();
	readonly #roots: AsyncDirectoryCapability[] = [];

	getRoot(capability: AsyncDirectoryCapability): BrowserFilesystemDescriptor {
		this.#roots.push(capability);
		return this.#inMemory.getRoot(capability.data);
	}

	/** Persist every loaded root back to its host directory. */
	async flush(): Promise<void> {
		const roots = this.#roots.splice(0);
		await Promise.all(roots.map(root => writeAsyncDirectoryTree(root.handle, root.data, root.snapshot)));
	}

	async dispose(): Promise<void> {
		await this.flush();
	}
}
