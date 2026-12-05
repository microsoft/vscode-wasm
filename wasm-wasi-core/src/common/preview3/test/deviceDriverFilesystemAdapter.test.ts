import { strict as assert } from 'assert';
import { describe, it } from 'mocha';

import { DeviceDriverFilesystemAdapter, loadDeviceDriverCapability } from '../deviceDriverFilesystemAdapter.js';
import type { DriverLike } from '../deviceDriverFilesystemAdapter.js';

// Real wasi:filesystem callers request an access mode explicitly; `openAt`'s test calls below
// use this full-access grant throughout rather than exercising the access-mode checks (covered
// separately), matching what the previous, unconditional-full-access behavior gave every
// descriptor.
const RW = { read: true, write: true, mutateDirectory: true };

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
	/** Top-level directory names that simulate a different mount's `deviceId`, the way crossing
	 * into a real mount point does. */
	readonly crossDeviceEntries = new Map<string, bigint>();

	async fd_create_prestat_fd(fd: number) {
		this.#fds.set(fd, { dir: this.root });
		return { fd, deviceId: 1n };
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
		const deviceId = parent.name === undefined ? this.crossDeviceEntries.get(path) ?? 1n : undefined;
		return { fd, deviceId };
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
	async fd_filestat_get(fileDescriptor: { fd: number }, result: { size: bigint }) {
		const { dir, name } = this.#fds.get(fileDescriptor.fd)!;
		result.size = BigInt((name ? dir.files.get(name) : undefined)?.length ?? 0);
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

	async path_rename(fileDescriptor: { fd: number }, oldPath: string, newFileDescriptor: { fd: number }, newPath: string) {
		const { dir, name } = this.#fds.get(fileDescriptor.fd)!;
		const oldParentDir = name ? dir.directories.get(name)! : dir;
		const { dir: newDir, name: newName } = this.#fds.get(newFileDescriptor.fd)!;
		const newParentDir = newName ? newDir.directories.get(newName)! : newDir;
		if (oldParentDir.files.has(oldPath)) {
			newParentDir.files.set(newPath, oldParentDir.files.get(oldPath)!);
			oldParentDir.files.delete(oldPath);
		} else {
			newParentDir.directories.set(newPath, oldParentDir.directories.get(oldPath)!);
			oldParentDir.directories.delete(oldPath);
		}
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
		const file = root.openAt({}, 'greeting.txt', {}, RW);
		const writeStream = file.writeViaStream(0n);
		(writeStream as unknown as { blockingWriteAndFlush(b: Uint8Array): void }).blockingWriteAndFlush(new TextEncoder().encode('goodbye'));
		await adapter.dispose();

		const reread = root.openAt({}, 'greeting.txt', {}, RW);
		const content = await readAll(reread.readViaStream(0n) as unknown as { blockingRead(len: bigint): Promise<Uint8Array> });
		assert.equal(new TextDecoder().decode(content), 'goodbye');

		// And a write visible directly through the fake driver (as a second
		// "wasip1" caller sharing the same driver instance would see it) is
		// immediately visible through the adapter too.
		driver.root.files.set('greeting.txt', new TextEncoder().encode('shared'));
		const sharedRead = root.openAt({}, 'greeting.txt', {}, RW);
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

		const file = root.openAt({}, 'a.txt', {}, RW);
		assert.equal(file.getType(), 'regular-file');
		const sub = root.openAt({}, 'sub', {}, RW);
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

		assert.throws(() => root.unlinkFileAt('missing'), (error: unknown) => error === 'no-entry');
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
		const created = root.openAt({}, 'sub/new.txt', { create: true }, RW);
		(created.writeViaStream(0n) as unknown as { blockingWriteAndFlush(b: Uint8Array): void }).blockingWriteAndFlush(new TextEncoder().encode('abc'));
		assert.equal(created.stat().size, 3n);
		await adapter.dispose();
		assert.deepEqual(driver.root.directories.get('sub')!.files.get('new.txt'), new TextEncoder().encode('abc'));
		assert.throws(() => root.openAt({}, 'sub/old.txt', { create: true, exclusive: true }, RW), (error: unknown) => error === 'exist');
		assert.throws(() => root.openAt({}, '../x', {}, RW), (error: unknown) => error === 'not-permitted');
	});

	it('renames files within the same driver, including across directories, and rejects cross-session renames as cross-device', async () => {
		const driver = new FakeDriver();
		driver.root.files.set('old.txt', new TextEncoder().encode('hi'));
		driver.root.directories.set('dir', new FakeDirectory());
		const capability = await loadDeviceDriverCapability(driver);
		const adapter = new DeviceDriverFilesystemAdapter();
		const root = adapter.getRoot(capability);
		const sub = root.openAt({}, 'dir', { directory: true }, RW);

		root.renameAt('old.txt', sub, 'new.txt');
		assert.equal(sub.statAt({}, 'new.txt').size, 2n);
		assert.throws(() => root.statAt({}, 'old.txt'), (error: unknown) => error === 'no-entry');

		const otherCapability = await loadDeviceDriverCapability(new FakeDriver());
		const otherAdapter = new DeviceDriverFilesystemAdapter();
		const otherRoot = otherAdapter.getRoot(otherCapability);
		assert.throws(() => sub.renameAt('new.txt', otherRoot, 'new.txt'), (error: unknown) => error === 'cross-device');

		await adapter.dispose();
		assert.ok(driver.root.directories.get('dir')!.files.has('new.txt'));
		assert.ok(!driver.root.files.has('old.txt'));
		await otherAdapter.dispose();
	});

	it('waits for a pending rename before opening an unopened file under its new name to write it', async () => {
		const driver = new FakeDriver();
		driver.root.files.set('old.txt', new TextEncoder().encode('hi'));
		const capability = await loadDeviceDriverCapability(driver);
		const adapter = new DeviceDriverFilesystemAdapter();
		const root = adapter.getRoot(capability);

		// A slow host rename: without waiting for it, the write below's own open could run
		// first and fail with no-entry, since the host hasn't renamed the file yet.
		const realPathRename = driver.path_rename.bind(driver);
		driver.path_rename = async (...args) => {
			await new Promise(resolve => setTimeout(resolve, 10));
			await realPathRename(...args);
		};
		const realPathOpen = driver.path_open.bind(driver);
		driver.path_open = async (...args) => {
			const [, , path, oflags] = args;
			if (path === 'new.txt' && (oflags & 1) === 0 && !driver.root.files.has('new.txt')) {
				throw new Error('no-entry: new.txt does not exist on the host yet');
			}
			return realPathOpen(...args);
		};

		root.renameAt('old.txt', root, 'new.txt');
		const file = root.openAt({}, 'new.txt', {}, RW);
		(file.writeViaStream(0n) as unknown as { blockingWriteAndFlush(b: Uint8Array): void }).blockingWriteAndFlush(new TextEncoder().encode('bye'));

		await adapter.dispose();
		assert.deepEqual(driver.root.files.get('new.txt'), new TextEncoder().encode('bye'));
		assert.ok(!driver.root.files.has('old.txt'));
	});

	it('does not deadlock creating a nested directory and then renaming its parent in the same invocation', async () => {
		const driver = new FakeDriver();
		const capability = await loadDeviceDriverCapability(driver);
		const adapter = new DeviceDriverFilesystemAdapter();
		const root = adapter.getRoot(capability);

		root.createDirectoryAt('a');
		const a = root.openAt({}, 'a', { directory: true }, RW);
		a.createDirectoryAt('b');
		root.renameAt('a', root, 'x');

		await adapter.dispose();
		assert.ok(driver.root.directories.get('x')?.directories.has('b'));
		assert.ok(!driver.root.directories.has('a'));
	}).timeout(2000);

	it('does not deadlock creating a file and then renaming its parent in the same invocation', async () => {
		const driver = new FakeDriver();
		const capability = await loadDeviceDriverCapability(driver);
		const adapter = new DeviceDriverFilesystemAdapter();
		const root = adapter.getRoot(capability);

		root.createDirectoryAt('a');
		const a = root.openAt({}, 'a', { directory: true }, RW);
		const file = a.openAt({}, 'file', { create: true }, RW);
		(file.writeViaStream(0n) as unknown as { blockingWriteAndFlush(b: Uint8Array): void }).blockingWriteAndFlush(new TextEncoder().encode('hi'));
		root.renameAt('a', root, 'x');

		await adapter.dispose();
		assert.deepEqual(driver.root.directories.get('x')?.files.get('file'), new TextEncoder().encode('hi'));
		assert.ok(!driver.root.directories.has('a'));
	}).timeout(2000);

	it('rejects a path that climbs above the descriptor it was resolved from', async () => {
		const driver = new FakeDriver();
		driver.root.files.set('secret.txt', new TextEncoder().encode('shh'));
		const aDir = new FakeDirectory();
		aDir.directories.set('b', new FakeDirectory());
		driver.root.directories.set('a', aDir);
		const capability = await loadDeviceDriverCapability(driver);
		const adapter = new DeviceDriverFilesystemAdapter();
		const root = adapter.getRoot(capability);
		const a = root.openAt({}, 'a', { directory: true }, RW);

		assert.throws(() => a.openAt({}, '../secret.txt', {}, RW), (error: unknown) => error === 'not-permitted');
		assert.throws(() => a.statAt({}, '../secret.txt'), (error: unknown) => error === 'not-permitted');
		assert.throws(() => a.unlinkFileAt('../secret.txt'), (error: unknown) => error === 'not-permitted');
		// Still allowed: a path that descends and returns to the starting descriptor by name,
		// never climbing above it.
		assert.equal(a.statAt({}, 'b/..').type, 'directory');
		await adapter.dispose();
	});

	it('rejects a rename across mounts sharing one session as cross-device, without moving the entry', async () => {
		const driver = new FakeDriver();
		driver.crossDeviceEntries.set('other-mount', 2n);
		driver.root.files.set('old.txt', new TextEncoder().encode('hi'));
		driver.root.directories.set('other-mount', new FakeDirectory());
		const capability = await loadDeviceDriverCapability(driver);
		const adapter = new DeviceDriverFilesystemAdapter();
		const root = adapter.getRoot(capability);
		const otherMount = root.openAt({}, 'other-mount', { directory: true }, RW);

		assert.throws(() => root.renameAt('old.txt', otherMount, 'old.txt'), (error: unknown) => error === 'cross-device');
		// Rejected before any mutation: the entry is still where it started.
		assert.equal(root.statAt({}, 'old.txt').size, 2n);
		await adapter.dispose();
	});

	it('allows renaming into a directory created earlier in the same invocation', async () => {
		const driver = new FakeDriver();
		driver.root.files.set('old.txt', new TextEncoder().encode('hi'));
		const capability = await loadDeviceDriverCapability(driver);
		const adapter = new DeviceDriverFilesystemAdapter();
		const root = adapter.getRoot(capability);

		root.createDirectoryAt('dest');
		// Must not be reported as cross-device just because the new directory has no
		// `deviceId` of its own yet - it was created under this same, single-device root.
		root.renameAt('old.txt', root, 'dest/old.txt');
		await adapter.dispose();
		assert.ok(driver.root.directories.get('dest')!.files.has('old.txt'));
	});

	it('renaming onto itself is a no-op, and renaming onto a compatible existing file replaces it', async () => {
		const driver = new FakeDriver();
		driver.root.files.set('a.txt', new TextEncoder().encode('a'));
		driver.root.files.set('b.txt', new TextEncoder().encode('b'));
		const capability = await loadDeviceDriverCapability(driver);
		const adapter = new DeviceDriverFilesystemAdapter();
		const root = adapter.getRoot(capability);

		// Same name, same parent: a no-op, not a conflict.
		root.renameAt('a.txt', root, 'a.txt');
		assert.equal(root.statAt({}, 'a.txt').size, 1n);

		// A file can replace another existing file.
		root.renameAt('a.txt', root, 'b.txt');
		assert.throws(() => root.statAt({}, 'a.txt'), (error: unknown) => error === 'no-entry');
		assert.equal(root.statAt({}, 'b.txt').size, 1n);

		await adapter.dispose();
		assert.deepEqual(driver.root.files.get('b.txt'), new TextEncoder().encode('a'));
		assert.ok(!driver.root.files.has('a.txt'));
	});

	it('rejects renaming onto an existing destination of an incompatible type', async () => {
		const driver = new FakeDriver();
		driver.root.files.set('file.txt', new TextEncoder().encode('x'));
		driver.root.directories.set('dir', new FakeDirectory());
		driver.root.directories.get('dir')!.files.set('child.txt', new Uint8Array());
		const capability = await loadDeviceDriverCapability(driver);
		const adapter = new DeviceDriverFilesystemAdapter();
		const root = adapter.getRoot(capability);

		assert.throws(() => root.renameAt('file.txt', root, 'dir'), (error: unknown) => error === 'is-directory');
		assert.throws(() => root.renameAt('dir', root, 'file.txt'), (error: unknown) => error === 'not-directory');
		await adapter.dispose();
	});

	it('enforces the access mode a descriptor was opened with', async () => {
		const driver = new FakeDriver();
		driver.root.files.set('file.txt', new TextEncoder().encode('x'));
		driver.root.directories.set('dir', new FakeDirectory());
		const capability = await loadDeviceDriverCapability(driver);
		const adapter = new DeviceDriverFilesystemAdapter();
		const root = adapter.getRoot(capability);

		const readOnly = root.openAt({}, 'file.txt', {}, { read: true });
		assert.deepEqual(readOnly.getFlags(), { read: true });
		assert.throws(() => readOnly.writeViaStream(0n), (error: unknown) => error === 'not-permitted');
		assert.throws(() => readOnly.setSize(0n), (error: unknown) => error === 'not-permitted');

		const writeOnly = root.openAt({}, 'file.txt', {}, { write: true });
		assert.throws(() => writeOnly.readViaStream(0n), (error: unknown) => error === 'not-permitted');

		const frozenDir = root.openAt({}, 'dir', { directory: true }, { read: true, mutateDirectory: false });
		assert.throws(() => frozenDir.createDirectoryAt('nested'), (error: unknown) => error === 'read-only');
		assert.throws(() => frozenDir.openAt({}, 'new.txt', { create: true }, { write: true }), (error: unknown) => error === 'read-only');
		assert.throws(() => root.renameAt('file.txt', frozenDir, 'moved.txt'), (error: unknown) => error === 'read-only');

		await adapter.dispose();
	});

	it('translates a driver error from walk() into a filesystem error-code instead of exposing it as-is', async () => {
		const driver = new FakeDriver();
		driver.root.files.set('broken.txt', new Uint8Array());
		const realPathFilestatGet = driver.path_filestat_get.bind(driver);
		driver.path_filestat_get = async (fd, flags, path, result) => {
			if (path === 'broken.txt') {
				throw { errno: 44 }; // noent, the way a real wasip1 WasiError is shaped
			}
			return realPathFilestatGet(fd, flags, path, result);
		};
		const capability = await loadDeviceDriverCapability(driver);
		const adapter = new DeviceDriverFilesystemAdapter();
		const root = adapter.getRoot(capability);

		assert.throws(() => root.statAt({}, 'broken.txt'), (error: unknown) => error === 'no-entry');
		const file = root.openAt({}, 'broken.txt', {}, RW) as unknown as { readViaStream(offset: bigint): { blockingRead(len: bigint): Promise<Uint8Array> } };
		await assert.rejects(file.readViaStream(0n).blockingRead(1n), (error: unknown) => error === 'no-entry');
		await adapter.dispose();
	});

	it('rebinds an already-open fd after its node is renamed, instead of writing through the stale pre-rename location', async () => {
		const driver = new FakeDriver();
		driver.root.files.set('old.txt', new TextEncoder().encode('hi'));
		const capability = await loadDeviceDriverCapability(driver);
		const adapter = new DeviceDriverFilesystemAdapter();
		const root = adapter.getRoot(capability);
		const file = root.openAt({}, 'old.txt', {}, RW) as unknown as { readViaStream(offset: bigint): { blockingRead(len: bigint): Promise<Uint8Array> } };
		// Read it first, so the underlying node's fd is already cached by the time it's renamed.
		await readAll(file.readViaStream(0n));

		root.renameAt('old.txt', root, 'new.txt');
		const renamed = root.openAt({}, 'new.txt', {}, RW) as unknown as { writeViaStream(offset: bigint): { blockingWriteAndFlush(bytes: Uint8Array): void } };
		renamed.writeViaStream(2n).blockingWriteAndFlush(new TextEncoder().encode('!'));

		await adapter.dispose();
		assert.equal(new TextDecoder().decode(driver.root.files.get('new.txt')), 'hi!');
		assert.ok(!driver.root.files.has('old.txt'));
	});

	it('rejects renaming a directory into itself or one of its own descendants', async () => {
		const driver = new FakeDriver();
		driver.root.directories.set('dir', new FakeDirectory());
		driver.root.directories.get('dir')!.directories.set('sub', new FakeDirectory());
		const capability = await loadDeviceDriverCapability(driver);
		const adapter = new DeviceDriverFilesystemAdapter();
		const root = adapter.getRoot(capability);
		const dir = root.openAt({}, 'dir', { directory: true }, RW);
		const sub = dir.openAt({}, 'sub', { directory: true }, RW);

		assert.throws(() => root.renameAt('dir', root, 'dir/child'), (error: unknown) => error === 'invalid');
		assert.throws(() => root.renameAt('dir', sub, 'dir'), (error: unknown) => error === 'invalid');
		// Untouched: still resolvable through the original path, not detached into a cycle.
		assert.equal(root.statAt({}, 'dir/sub').type, 'directory');
		await adapter.dispose();
	});

	it('re-reads the live end of file for every append, instead of a stale cached size', async () => {
		const driver = new FakeDriver();
		driver.root.files.set('log.txt', new TextEncoder().encode('abc'));
		const capability = await loadDeviceDriverCapability(driver);
		const adapter = new DeviceDriverFilesystemAdapter();
		const file = adapter.getRoot(capability).openAt({}, 'log.txt', {}, RW);

		// Simulates another writer (a Preview 1 process, VS Code itself) extending the file
		// after the capability snapshotted its size.
		driver.root.files.set('log.txt', new TextEncoder().encode('abcdef'));
		(file.appendViaStream() as unknown as { blockingWriteAndFlush(b: Uint8Array): void }).blockingWriteAndFlush(new TextEncoder().encode('ghi'));
		await adapter.dispose();
		assert.deepEqual(driver.root.files.get('log.txt'), new TextEncoder().encode('abcdefghi'));
	});

	it('rethrows a failed write from dispose', async () => {
		const driver = new FakeDriver();
		driver.root.files.set('f.txt', new Uint8Array());
		driver.fd_pwrite = async () => { throw new Error('disk full'); };
		const capability = await loadDeviceDriverCapability(driver);
		const adapter = new DeviceDriverFilesystemAdapter();
		const file = adapter.getRoot(capability).openAt({}, 'f.txt', {}, RW);
		(file.writeViaStream(0n) as unknown as { blockingWriteAndFlush(b: Uint8Array): void }).blockingWriteAndFlush(new Uint8Array(1));
		await assert.rejects(adapter.dispose(), /disk full/);
	});

	it('does not run a mutation queued after one that already failed, as a copy-then-delete mv fallback would', async () => {
		const driver = new FakeDriver();
		driver.root.files.set('source.txt', new TextEncoder().encode('data'));
		driver.fd_pwrite = async () => { throw new Error('disk full'); };
		const capability = await loadDeviceDriverCapability(driver);
		const adapter = new DeviceDriverFilesystemAdapter();
		const root = adapter.getRoot(capability);

		// A cross-mount `mv` falls back to writing the destination, then deleting the
		// source - both issued without waiting for the write to actually finish.
		const dest = root.openAt({}, 'dest.txt', { create: true }, RW);
		(dest.writeViaStream(0n) as unknown as { blockingWriteAndFlush(b: Uint8Array): void }).blockingWriteAndFlush(new TextEncoder().encode('data'));
		root.unlinkFileAt('source.txt');

		await assert.rejects(adapter.dispose(), /disk full/);
		// The source must survive a failed destination write, not be deleted anyway.
		assert.ok(driver.root.files.has('source.txt'));
	});

	it('does not emit an unhandled rejection when a queued write fails before dispose() is called', async () => {
		const driver = new FakeDriver();
		driver.root.files.set('f.txt', new Uint8Array());
		driver.fd_pwrite = async () => { throw new Error('disk full'); };
		const capability = await loadDeviceDriverCapability(driver);
		const adapter = new DeviceDriverFilesystemAdapter();
		const file = adapter.getRoot(capability).openAt({}, 'f.txt', {}, RW);
		(file.writeViaStream(0n) as unknown as { blockingWriteAndFlush(b: Uint8Array): void }).blockingWriteAndFlush(new Uint8Array(1));

		const unhandled: unknown[] = [];
		const onUnhandledRejection = (reason: unknown) => unhandled.push(reason);
		process.on('unhandledRejection', onUnhandledRejection);
		try {
			// Simulates the guest continuing to run for a while after the write was queued,
			// before whatever eventually disposes the import scope gets around to it.
			await new Promise(resolve => setTimeout(resolve, 10));
		} finally {
			process.off('unhandledRejection', onUnhandledRejection);
		}
		assert.deepEqual(unhandled, []);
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
