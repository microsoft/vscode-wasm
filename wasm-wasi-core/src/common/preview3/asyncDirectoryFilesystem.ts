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

export interface AsyncDirectoryCapability {
	handle: AsyncDirectoryHandle;
	data: FileData;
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
		this.files.set(name, content);
	}

	async getOrCreateDirectory(name: string): Promise<InMemoryDirectoryHandle> {
		let directory = this.directories.get(name);
		if (directory === undefined) {
			directory = new InMemoryDirectoryHandle();
			this.directories.set(name, directory);
		}
		return directory;
	}

	async remove(name: string, _options: { recursive: boolean }): Promise<void> {
		this.files.delete(name);
		this.directories.delete(name);
	}
}

/** Load a host directory into an in-memory tree, ready to hand to `AsyncDirectoryFilesystemAdapter.getRoot`. */
export async function loadAsyncDirectoryCapability(handle: AsyncDirectoryHandle): Promise<AsyncDirectoryCapability> {
	return { handle, data: { dir: await readEntries(handle) } };
}

async function readEntries(handle: AsyncDirectoryHandle): Promise<Record<string, FileDataEntry>> {
	const dir: Record<string, FileDataEntry> = {};
	for (const entry of await handle.list()) {
		dir[entry.name] = entry.isDirectory
			? { dir: await readEntries(handle.getDirectory(entry.name)) }
			: { source: await handle.readFile(entry.name) };
	}
	return dir;
}

/** Persist an in-memory tree (as mirrored by `loadAsyncDirectoryCapability`, possibly mutated since) back to a host directory. */
export async function writeAsyncDirectoryTree(handle: AsyncDirectoryHandle, data: FileData): Promise<void> {
	await writeEntries(handle, data.dir ?? {});
}

async function writeEntries(handle: AsyncDirectoryHandle, dir: Record<string, FileDataEntry>): Promise<void> {
	const seen = new Set(Object.keys(dir));
	for (const entry of await handle.list()) {
		if (!seen.has(entry.name)) {
			await handle.remove(entry.name, { recursive: true });
		}
	}
	for (const [name, entry] of Object.entries(dir)) {
		if (entry.symlink !== undefined) {
			// Not representable through the generic async directory handle;
			// hosts without native symlink support (e.g. VS Code's workspace fs)
			// can't persist one anyway.
			continue;
		}
		if (entry.dir) {
			await writeEntries(await handle.getOrCreateDirectory(name), entry.dir);
			continue;
		}
		const source = entry.source ?? new Uint8Array();
		await handle.writeFile(name, typeof source === 'string' ? new TextEncoder().encode(source) : source);
	}
}

/**
 * Browser filesystem adapter backed by an asynchronous host directory (OPFS,
 * VS Code's workspace fs, ...), for hosts `@bytecodealliance/preview2-shim`
 * and `@bytecodealliance/preview3-shim` don't ship an adapter for directly.
 *
 * Every guest-facing `Descriptor` operation is delegated to
 * `InMemoryFilesystemAdapter` and stays synchronous; only the initial load
 * (`loadAsyncDirectoryCapability`) and the final `dispose()` round-trip to
 * the host. Unlike `OpfsFilesystemAdapter`, writes are not persisted until
 * `dispose()` - appropriate for this package's one-shot-process model, where
 * every command gets a fresh import scope disposed when it exits.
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
		await Promise.all(this.#roots.map(root => writeAsyncDirectoryTree(root.handle, root.data)));
	}

	async dispose(): Promise<void> {
		await this.flush();
	}
}
