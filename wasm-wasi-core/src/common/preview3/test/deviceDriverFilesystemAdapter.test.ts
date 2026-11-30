import { strict as assert } from 'assert';
import { describe, it } from 'mocha';

import { DeviceDriverFilesystemAdapter, loadDeviceDriverCapability } from '../deviceDriverFilesystemAdapter.js';
import type { DriverLike } from '../deviceDriverFilesystemAdapter.js';

/**
 * A minimal in-memory stand-in for `FileSystemDeviceDriver`, used instead of
 * a real `vscode.workspace.fs`-backed driver so this suite can run under
 * plain mocha. The point of these tests is to prove `DeviceDriverFilesystemAdapter`
 * reads/writes live against whatever driver it's given - not to exercise a
 * real VS Code filesystem (that needs a real VS Code host, see the pending
 * test below).
 */
class FakeDirectory {
	readonly files = new Map<string, Uint8Array>();
	readonly directories = new Map<string, FakeDirectory>();
}

class FakeDriver implements DriverLike {
	readonly root = new FakeDirectory();
	readonly #fds = new Map<number, { dir: FakeDirectory; name?: string }>();

	async fd_create_prestat_fd(fd: number) {
		this.#fds.set(fd, { dir: this.root });
		return { fd };
	}

	async fd_readdir(fileDescriptor: { fd: number }) {
		const entry = this.#fds.get(fileDescriptor.fd)!;
		const dir = entry.name ? entry.dir.directories.get(entry.name)! : entry.dir;
		return [
			...[...dir.files.keys()].map(d_name => ({ d_name, d_type: 4 })),
			...[...dir.directories.keys()].map(d_name => ({ d_name, d_type: 3 }))
		];
	}

	async path_open(fileDescriptor: { fd: number }, _dirflags: number, path: string, oflags: number, _rightsBase: bigint, _rightsInheriting: bigint, _fdflags: number, fdProvider: { next(): number }) {
		const parent = this.#fds.get(fileDescriptor.fd)!;
		const parentDir = parent.name ? parent.dir.directories.get(parent.name)! : parent.dir;
		const isDirectoryOpen = (oflags & (1 << 1)) !== 0;
		if ((oflags & 1) !== 0 && !parentDir.files.has(path)) {
			parentDir.files.set(path, new Uint8Array());
		}
		if (isDirectoryOpen && !parentDir.directories.has(path)) {
			parentDir.directories.set(path, new FakeDirectory());
		}
		const fd = fdProvider.next();
		this.#fds.set(fd, { dir: parentDir, name: path });
		return { fd };
	}

	async fd_close(_fileDescriptor: { fd: number }) { /* nothing to release */ }
	async fd_filestat_set_size(fileDescriptor: { fd: number }, size: bigint) {
		const { dir, name } = this.#fds.get(fileDescriptor.fd)!;
		const existing = dir.files.get(name!) ?? new Uint8Array();
		const next = new Uint8Array(Number(size));
		next.set(existing.subarray(0, next.length));
		dir.files.set(name!, next);
	}
	async path_filestat_get(fileDescriptor: { fd: number }, _flags: number, path: string, result: { size: bigint }) {
		const parent = this.#fds.get(fileDescriptor.fd)!;
		const parentDir = parent.name ? parent.dir.directories.get(parent.name)! : parent.dir;
		result.size = BigInt(parentDir.files.get(path)?.length ?? 0);
	}
	async fd_pread(fileDescriptor: { fd: number }, offset: bigint, buffers: Uint8Array[]) {
		const { dir, name } = this.#fds.get(fileDescriptor.fd)!;
		const content = dir.files.get(name!) ?? new Uint8Array();
		const start = Number(offset);
		const slice = content.subarray(start, start + buffers[0].length);
		buffers[0].set(slice);
		return slice.length;
	}

	async fd_pwrite(fileDescriptor: { fd: number }, offset: bigint, buffers: Uint8Array[]) {
		const { dir, name } = this.#fds.get(fileDescriptor.fd)!;
		const existing = dir.files.get(name!) ?? new Uint8Array();
		const start = Number(offset);
		const needed = start + buffers[0].length;
		const next = needed > existing.length ? new Uint8Array(needed) : existing.slice();
		next.set(existing.subarray(0, Math.min(existing.length, next.length)));
		next.set(buffers[0], start);
		dir.files.set(name!, next);
		return buffers[0].length;
	}

	async path_create_directory(fileDescriptor: { fd: number }, path: string) {
		const { dir, name } = this.#fds.get(fileDescriptor.fd)!;
		const parentDir = name ? dir.directories.get(name)! : dir;
		parentDir.directories.set(path, new FakeDirectory());
	}

	async path_unlink_file(fileDescriptor: { fd: number }, path: string) {
		const { dir, name } = this.#fds.get(fileDescriptor.fd)!;
		const parentDir = name ? dir.directories.get(name)! : dir;
		parentDir.files.delete(path);
	}

	async path_remove_directory(fileDescriptor: { fd: number }, path: string) {
		const { dir, name } = this.#fds.get(fileDescriptor.fd)!;
		const parentDir = name ? dir.directories.get(name)! : dir;
		parentDir.directories.delete(path);
	}
}

async function readAll(stream: { blockingRead(len: bigint): Promise<Uint8Array> }): Promise<Uint8Array> {
	const chunks: Uint8Array[] = [];
	try {
		while (true) {
			chunks.push(await stream.blockingRead(1024n));
		}
	} catch {
		// 'closed' - end of stream, same contract `readableFromPreview2Input` expects.
	}
	const total = chunks.reduce((n, c) => n + c.length, 0);
	const result = new Uint8Array(total);
	let offset = 0;
	for (const chunk of chunks) {
		result.set(chunk, offset);
		offset += chunk.length;
	}
	return result;
}

describe('DeviceDriverFilesystemAdapter', () => {
	it('writes and reads content live against the given driver, not a snapshot', async () => {
		const driver = new FakeDriver();
		driver.root.files.set('greeting.txt', new TextEncoder().encode('hello'));

		const capability = await loadDeviceDriverCapability(driver);
		const adapter = new DeviceDriverFilesystemAdapter();
		const root = adapter.getRoot(capability);

		// A write made after the capability was loaded is visible on a fresh read -
		// proof content isn't served from the metadata snapshot taken at load time.
		const file = root.openAt({}, 'greeting.txt', {}, {});
		const writeStream = file.writeViaStream(0n);
		(writeStream as unknown as { blockingWriteAndFlush(b: Uint8Array): void }).blockingWriteAndFlush(new TextEncoder().encode('goodbye'));
		await adapter.dispose();

		const reread = root.openAt({}, 'greeting.txt', {}, {});
		const content = await readAll(reread.readViaStream(0n) as unknown as { blockingRead(len: bigint): Promise<Uint8Array> });
		assert.equal(new TextDecoder().decode(content), 'goodbye');

		// And a write visible directly through the fake driver (as a second
		// "wasip1" caller sharing the same driver instance would see it) is
		// immediately visible through the adapter too.
		driver.root.files.set('greeting.txt', new TextEncoder().encode('shared'));
		const sharedRead = root.openAt({}, 'greeting.txt', {}, {});
		const sharedContent = await readAll(sharedRead.readViaStream(0n) as unknown as { blockingRead(len: bigint): Promise<Uint8Array> });
		assert.equal(new TextDecoder().decode(sharedContent), 'shared');
	});

	it('reports directory structure snapshotted at load time', async () => {
		const driver = new FakeDriver();
		driver.root.files.set('a.txt', new Uint8Array());
		driver.root.directories.set('sub', new FakeDirectory());

		const capability = await loadDeviceDriverCapability(driver);
		const adapter = new DeviceDriverFilesystemAdapter();
		const root = adapter.getRoot(capability);

		assert.equal(root.getType(), 'directory');
		const stream = root.readDirectory();
		const names = new Set<string>();
		let entry;
		while ((entry = stream.readDirectoryEntry()) !== undefined) {
			names.add(entry.name);
		}
		assert.deepEqual(names, new Set(['a.txt', 'sub']));

		const file = root.openAt({}, 'a.txt', {}, {});
		assert.equal(file.getType(), 'regular-file');
		const sub = root.openAt({}, 'sub', {}, {});
		assert.equal(sub.getType(), 'directory');
	});

	it('creates and removes directories/files live against the driver', async () => {
		const driver = new FakeDriver();
		const capability = await loadDeviceDriverCapability(driver);
		const adapter = new DeviceDriverFilesystemAdapter();
		const root = adapter.getRoot(capability);

		root.createDirectoryAt('created');
		await adapter.dispose();
		assert.ok(driver.root.directories.has('created'));

		assert.throws(() => root.unlinkFileAt('missing'), { tag: 'no-entry' });
		await adapter.dispose();
	});

	it('creates files on first write, resolves nested paths and reports sizes', async () => {
		const driver = new FakeDriver();
		driver.root.directories.set('sub', new FakeDirectory());
		driver.root.directories.get('sub')!.files.set('old.txt', new TextEncoder().encode('12345'));
		const capability = await loadDeviceDriverCapability(driver);
		const adapter = new DeviceDriverFilesystemAdapter();
		const root = adapter.getRoot(capability);
		assert.equal(root.statAt({}, 'sub/old.txt').size, 5n);
		const created = root.openAt({}, 'sub/new.txt', { create: true }, {});
		(created.writeViaStream(0n) as unknown as { blockingWriteAndFlush(b: Uint8Array): void }).blockingWriteAndFlush(new TextEncoder().encode('abc'));
		assert.equal(created.stat().size, 3n);
		await adapter.dispose();
		assert.deepEqual(driver.root.directories.get('sub')!.files.get('new.txt'), new TextEncoder().encode('abc'));
		assert.throws(() => root.openAt({}, 'sub/old.txt', { create: true, exclusive: true }, {}), { tag: 'exist' });
		assert.throws(() => root.openAt({}, '../x', {}, {}), { tag: 'not-permitted' });
	});

	it('rethrows a failed write from dispose', async () => {
		const driver = new FakeDriver();
		driver.root.files.set('f.txt', new Uint8Array());
		driver.fd_pwrite = async () => { throw new Error('disk full'); };
		const capability = await loadDeviceDriverCapability(driver);
		const adapter = new DeviceDriverFilesystemAdapter();
		const file = adapter.getRoot(capability).openAt({}, 'f.txt', {}, {});
		(file.writeViaStream(0n) as unknown as { blockingWriteAndFlush(b: Uint8Array): void }).blockingWriteAndFlush(new Uint8Array(1));
		await assert.rejects(adapter.dispose(), /disk full/);
	});

	it.skip('wasip1 and Preview 3 mounts of the same VS Code folder see each other\'s writes (needs a real VS Code host)', () => {
		// Would assert: build a `FileSystemDeviceDriver` for a real workspace
		// folder via `kernel.ts`'s `WasiKernel.getOrCreateFileSystemByDescriptor`
		// (the same path `api.ts`'s `createDeviceDriverFilesystemAdapter` uses),
		// write a file through a wasip1 `WasmProcess`/`RootFileSystem` mount of
		// that folder, then read it back through a Preview 3 component mounted
		// via `createDeviceDriverFilesystemAdapter` on the same URI (and vice
		// versa) - and assert both see the write without any explicit sync
		// step, proving they share one live driver instance rather than two
		// independently-synced filesystem stacks. `vscode.workspace.fs` and a
		// real extension host are required to construct that driver, which
		// plain mocha (this suite's runner) doesn't provide; this needs
		// `wasm-wasi-core`'s `test:desktop`/`test:web` runner instead.
	});
});
