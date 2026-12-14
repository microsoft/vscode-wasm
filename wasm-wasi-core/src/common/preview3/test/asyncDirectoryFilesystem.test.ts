import { strict as assert } from 'assert';
import { describe, it } from 'mocha';

import { AsyncDirectoryFilesystemAdapter, InMemoryDirectoryHandle, loadAsyncDirectoryCapability, writeAsyncDirectoryTree } from '../asyncDirectoryFilesystem.js';
import { FakeDirectory } from './fixtures/fakeAsyncDirectory.js';

describe('AsyncDirectoryFilesystemAdapter', () => {
	it('loads an existing tree into memory', async () => {
		const root = new FakeDirectory();
		await root.writeFile('a.txt', new TextEncoder().encode('hello'));
		const subdir = await root.getOrCreateDirectory('sub');
		await subdir.writeFile('b.txt', new TextEncoder().encode('world'));

		const capability = await loadAsyncDirectoryCapability(root);
		assert.deepEqual(Object.keys(capability.data.dir ?? {}).sort(), ['a.txt', 'sub']);
		assert.deepEqual(capability.data.dir?.sub.dir?.['b.txt'].source, new TextEncoder().encode('world'));
	});

	it('writes new files and directories back on dispose', async () => {
		const root = new FakeDirectory();
		const capability = await loadAsyncDirectoryCapability(root);

		const adapter = new AsyncDirectoryFilesystemAdapter();
		adapter.getRoot(capability);

		// Mutating the loaded tree directly is equivalent to what a guest's
		// Descriptor writes do through InMemoryFilesystemAdapter.
		capability.data.dir!['new.txt'] = { source: new TextEncoder().encode('fresh') };

		await adapter.dispose();

		const written = await root.readFile('new.txt');
		assert.deepEqual(written, new TextEncoder().encode('fresh'));
	});

	it('removes files and directories that were deleted from the tree', async () => {
		const root = new FakeDirectory();
		await root.writeFile('stale.txt', new TextEncoder().encode('old'));
		const capability = await loadAsyncDirectoryCapability(root);

		delete capability.data.dir!['stale.txt'];

		const adapter = new AsyncDirectoryFilesystemAdapter();
		adapter.getRoot(capability);
		await adapter.dispose();

		assert.deepEqual(await root.list(), []);
	});

	it('refuses to delete a snapshotted directory that a concurrent writer added entries to', async () => {
		const root = new FakeDirectory();
		const dir = await root.getOrCreateDirectory('d');
		await dir.writeFile('a.txt', new TextEncoder().encode('a'));
		const capability = await loadAsyncDirectoryCapability(root);

		// Another writer adds an entry the snapshot never saw, then the guest deletes
		// both the file it did see and the directory itself.
		await dir.writeFile('new.txt', new TextEncoder().encode('unseen'));
		delete capability.data.dir!.d.dir!['a.txt'];
		delete capability.data.dir!.d;

		const adapter = new AsyncDirectoryFilesystemAdapter();
		adapter.getRoot(capability);
		await assert.rejects(adapter.dispose());
		// The unseen entry must survive - not be silently deleted along with 'd/a.txt'.
		assert.deepEqual(await dir.readFile('new.txt'), new TextEncoder().encode('unseen'));
	});

	it('leaves host entries created after load and unchanged files alone', async () => {
		const root = new FakeDirectory();
		await root.writeFile('keep.txt', new TextEncoder().encode('same'));
		const capability = await loadAsyncDirectoryCapability(root);
		await root.writeFile('concurrent.txt', new TextEncoder().encode('from another writer'));
		await root.writeFile('keep.txt', new TextEncoder().encode('changed on host'));
		const adapter = new AsyncDirectoryFilesystemAdapter();
		adapter.getRoot(capability);
		await adapter.dispose();
		assert.equal(new TextDecoder().decode(await root.readFile('concurrent.txt')), 'from another writer');
		assert.equal(new TextDecoder().decode(await root.readFile('keep.txt')), 'changed on host');
	});

	it('writes back a guest change even when the old and new content collide under a 32-bit hash', async () => {
		// `68a2f75a72095755` and `fd65e3b0d80c6c61` are distinct 8-byte contents that both hash
		// to 1374134871 under the FNV-1a-style mix this adapter used to compare file contents
		// with. A write replacing one with the other must not be mistaken for no change at all.
		const original = Buffer.from('68a2f75a72095755', 'hex');
		const changed = Buffer.from('fd65e3b0d80c6c61', 'hex');
		const root = new FakeDirectory();
		await root.writeFile('f.bin', new Uint8Array(original));
		const capability = await loadAsyncDirectoryCapability(root);

		capability.data.dir!['f.bin'] = { source: new Uint8Array(changed) };

		const adapter = new AsyncDirectoryFilesystemAdapter();
		adapter.getRoot(capability);
		await adapter.dispose();
		assert.deepEqual(await root.readFile('f.bin'), new Uint8Array(changed));
	});

	it('still writes back a same-length guest change made in place through the real descriptor API', async () => {
		// `InMemoryFilesystemAdapter.writeViaStream` can overwrite its `source` array in place
		// (reusing the backing buffer) when a write fits within the file's current length,
		// rather than always replacing it with a new array - the snapshot used to decide
		// whether a file is unchanged must not alias that same array.
		const root = new FakeDirectory();
		await root.writeFile('f.bin', new TextEncoder().encode('aaaa'));
		const capability = await loadAsyncDirectoryCapability(root);

		const adapter = new AsyncDirectoryFilesystemAdapter();
		const file = (adapter.getRoot(capability) as unknown as {
			openAt(pathFlags: unknown, path: string, openFlags: unknown, flags: unknown): { writeViaStream(offset: bigint): { blockingWriteAndFlush(bytes: Uint8Array): void } };
		}).openAt({}, 'f.bin', {}, {});
		file.writeViaStream(0n).blockingWriteAndFlush(new TextEncoder().encode('bbbb'));

		await adapter.dispose();
		assert.equal(new TextDecoder().decode(await root.readFile('f.bin')), 'bbbb');
	});

	it('keeps an InMemoryDirectoryHandle mount isolated from the mirrored tree a guest write can mutate in place', async () => {
		const root = new InMemoryDirectoryHandle();
		await root.writeFile('f.bin', new TextEncoder().encode('aaaa'));
		const capability = await loadAsyncDirectoryCapability(root);

		const adapter = new AsyncDirectoryFilesystemAdapter();
		const file = (adapter.getRoot(capability) as unknown as {
			openAt(pathFlags: unknown, path: string, openFlags: unknown, flags: unknown): { writeViaStream(offset: bigint): { blockingWriteAndFlush(bytes: Uint8Array): void } };
		}).openAt({}, 'f.bin', {}, {});
		// Before dispose() has persisted anything, the handle's own storage must still read
		// back the original content, not whatever the guest just wrote into the mirrored tree.
		file.writeViaStream(0n).blockingWriteAndFlush(new TextEncoder().encode('bbbb'));
		assert.equal(new TextDecoder().decode(await root.readFile('f.bin')), 'aaaa');

		await adapter.dispose();
		assert.equal(new TextDecoder().decode(await root.readFile('f.bin')), 'bbbb');
	});

	it('loads and writes back a file literally named __proto__ instead of reassigning the tree\'s prototype', async () => {
		const root = new FakeDirectory();
		await root.writeFile('__proto__', new TextEncoder().encode('danger'));
		const capability = await loadAsyncDirectoryCapability(root);

		assert.deepEqual(Object.keys(capability.data.dir ?? {}), ['__proto__']);
		assert.deepEqual(capability.data.dir!['__proto__'], { source: new TextEncoder().encode('danger') });

		capability.data.dir!['__proto__'] = { source: new TextEncoder().encode('changed') };
		const adapter = new AsyncDirectoryFilesystemAdapter();
		adapter.getRoot(capability);
		await adapter.dispose();
		assert.equal(new TextDecoder().decode(await root.readFile('__proto__')), 'changed');
	});

	it('deletes a loaded file named toString, constructor, or __proto__ on the host when the guest removes it', async () => {
		for (const name of ['toString', 'constructor', '__proto__']) {
			const root = new FakeDirectory();
			await root.writeFile(name, new TextEncoder().encode('x'));
			const capability = await loadAsyncDirectoryCapability(root);

			delete capability.data.dir![name];
			const adapter = new AsyncDirectoryFilesystemAdapter();
			adapter.getRoot(capability);
			await adapter.dispose();
			assert.deepEqual(await root.list(), [], `expected ${name} to be removed from the host`);
		}
	});

	it('deletes toString/constructor/__proto__ even from a plain-object directory tree, not just this module\'s own null-prototype ones', async () => {
		// A directory the preview2-shim itself created for the guest is a plain `{}`, where
		// `name in dir` and an own-property check can disagree for these particular names -
		// unlike this module's own null-prototype dirs, which have no inherited properties to
		// cause that disagreement in the first place.
		for (const name of ['toString', 'constructor', '__proto__']) {
			const root = new FakeDirectory();
			await root.writeFile(name, new TextEncoder().encode('x'));
			const dir: Record<string, { source: Uint8Array }> = {};
			const snapshot = new Map([[name, { bytes: new TextEncoder().encode('x') }]]);
			await writeAsyncDirectoryTree(root, { dir }, snapshot);
			assert.deepEqual(await root.list(), [], `expected ${name} to be removed from the host`);
		}
	});

	it('keeps the source of a renamed file intact when writing the destination fails', async () => {
		const root = new FakeDirectory();
		await root.writeFile('old.txt', new TextEncoder().encode('data'));
		const capability = await loadAsyncDirectoryCapability(root);

		// Simulates the guest renaming old.txt to new.txt: the snapshot still has old.txt,
		// the live tree only has new.txt.
		delete capability.data.dir!['old.txt'];
		capability.data.dir!['new.txt'] = { source: new TextEncoder().encode('data') };
		const realWriteFile = root.writeFile.bind(root);
		root.writeFile = async (name, content) => {
			if (name === 'new.txt') {
				throw new Error('disk full');
			}
			return realWriteFile(name, content);
		};

		const adapter = new AsyncDirectoryFilesystemAdapter();
		adapter.getRoot(capability);
		await assert.rejects(adapter.dispose(), /disk full/);
		assert.deepEqual(await root.readFile('old.txt'), new TextEncoder().encode('data'));
	});

	it('keeps the source intact when a cross-directory move\'s destination write fails', async () => {
		const root = new FakeDirectory();
		const a = await root.getOrCreateDirectory('a');
		await root.getOrCreateDirectory('b');
		await a.writeFile('old.txt', new TextEncoder().encode('data'));
		const capability = await loadAsyncDirectoryCapability(root);

		// Simulates the guest moving a/old.txt to b/new.txt.
		delete capability.data.dir!.a.dir!['old.txt'];
		capability.data.dir!.b.dir!['new.txt'] = { source: new TextEncoder().encode('data') };
		const b = root.getDirectory('b');
		const realWriteFile = b.writeFile.bind(b);
		b.writeFile = async (name, content) => {
			if (name === 'new.txt') {
				throw new Error('disk full');
			}
			return realWriteFile(name, content);
		};

		const adapter = new AsyncDirectoryFilesystemAdapter();
		adapter.getRoot(capability);
		await assert.rejects(adapter.dispose(), /disk full/);
		assert.deepEqual(await a.readFile('old.txt'), new TextEncoder().encode('data'));
	});

	it('keeps the original file intact when staging a directory replacement fails', async () => {
		const root = new FakeDirectory();
		await root.writeFile('a', new TextEncoder().encode('data'));
		const capability = await loadAsyncDirectoryCapability(root);

		// Simulates `rm a && mkdir a && touch a/child`: the snapshot still has the file `a`,
		// the live tree now has a directory `a` with one child.
		capability.data.dir!.a = { dir: { 'child': { source: new TextEncoder().encode('new') } } };
		// Every directory handed out by getOrCreateDirectory fails to write 'child', whether
		// that's the real `a` (the old, unsafe delete-then-create order) or a staging directory
		// written before `a` is touched at all (the fix) - either way, the file `a` must still
		// be there afterward if this write never actually succeeds.
		const realGetOrCreateDirectory = root.getOrCreateDirectory.bind(root);
		root.getOrCreateDirectory = async (name: string) => {
			const dir = await realGetOrCreateDirectory(name);
			const realWriteFile = dir.writeFile.bind(dir);
			dir.writeFile = async (fileName: string, content: Uint8Array) => {
				if (fileName === 'child') {
					throw new Error('disk full');
				}
				return realWriteFile(fileName, content);
			};
			return dir;
		};

		const adapter = new AsyncDirectoryFilesystemAdapter();
		adapter.getRoot(capability);
		await assert.rejects(adapter.dispose(), /disk full/);
		assert.deepEqual(await root.readFile('a'), new TextEncoder().encode('data'));
	});

	it('keeps the original directory intact when staging a file replacement fails', async () => {
		const root = new FakeDirectory();
		const a = await root.getOrCreateDirectory('a');
		await a.writeFile('child.txt', new TextEncoder().encode('inside'));
		const capability = await loadAsyncDirectoryCapability(root);

		// Simulates `rm -rf a && touch a`: the snapshot still has the directory `a`, the live
		// tree now has a file `a`.
		capability.data.dir!.a = { source: new TextEncoder().encode('new') };
		const realWriteFile = root.writeFile.bind(root);
		root.writeFile = async (name, content) => {
			if (name.startsWith('a.')) {
				throw new Error('disk full');
			}
			return realWriteFile(name, content);
		};

		const adapter = new AsyncDirectoryFilesystemAdapter();
		adapter.getRoot(capability);
		await assert.rejects(adapter.dispose(), /disk full/);
		assert.deepEqual(await a.readFile('child.txt'), new TextEncoder().encode('inside'));
	});

	it('keeps the original file recoverable under a backup name when installing an already-staged directory replacement fails', async () => {
		const root = new FakeDirectory();
		await root.writeFile('a', new TextEncoder().encode('original'));
		const capability = await loadAsyncDirectoryCapability(root);

		// Simulates `rm a && mkdir a && touch a/child`, but failing while moving the already
		// fully-staged new directory into place at `a` itself, not while writing it under its
		// own staging name (covered by the test above).
		capability.data.dir!.a = { dir: { 'child': { source: new TextEncoder().encode('new') } } };
		const realGetOrCreateDirectory = root.getOrCreateDirectory.bind(root);
		root.getOrCreateDirectory = async (name: string) => {
			const dir = await realGetOrCreateDirectory(name);
			if (name === 'a') {
				// Only the real target, resolved once the staged subtree is already complete
				// and being copied into place - never the staging directory itself.
				dir.writeFile = async () => { throw new Error('disk full'); };
			}
			return dir;
		};

		const adapter = new AsyncDirectoryFilesystemAdapter();
		adapter.getRoot(capability);
		await assert.rejects(adapter.dispose(), /disk full/);

		// The original file was already removed to make room for the directory, but its
		// content must still be recoverable somewhere on the host under a backup name, not
		// lost outright.
		const entries = await root.list();
		const backups = entries.filter(entry => !entry.isDirectory && entry.name.startsWith('a.vscode-wasm-staging-'));
		assert.equal(backups.length, 1);
		assert.deepEqual(await root.readFile(backups[0].name), new TextEncoder().encode('original'));
	});

	it('keeps the original directory recoverable under a backup name when installing an already-staged file replacement fails', async () => {
		const root = new FakeDirectory();
		const a = await root.getOrCreateDirectory('a');
		await a.writeFile('child.txt', new TextEncoder().encode('inside'));
		const capability = await loadAsyncDirectoryCapability(root);

		// Simulates `rm -rf a && touch a`, but failing while installing the already-staged
		// file content at `a` itself, not while writing it under its own staging name
		// (covered by the test above).
		capability.data.dir!.a = { source: new TextEncoder().encode('replaced') };
		const realWriteFile = root.writeFile.bind(root);
		root.writeFile = async (name, content) => {
			if (name === 'a') {
				throw new Error('disk full');
			}
			return realWriteFile(name, content);
		};

		const adapter = new AsyncDirectoryFilesystemAdapter();
		adapter.getRoot(capability);
		await assert.rejects(adapter.dispose(), /disk full/);

		// The original directory was already removed to make room for the file, but its
		// content must still be recoverable under a backup name, not lost outright.
		const entries = await root.list();
		const backups = entries.filter(entry => entry.isDirectory && entry.name.startsWith('a.vscode-wasm-staging-'));
		assert.equal(backups.length, 1);
		assert.deepEqual(await root.getDirectory(backups[0].name).readFile('child.txt'), new TextEncoder().encode('inside'));
	});

	it('keeps a type-changing replacement\'s original content intact when an unrelated sibling write fails elsewhere in the tree', async () => {
		const root = new FakeDirectory();
		const a = await root.getOrCreateDirectory('a');
		await a.writeFile('original.txt', new TextEncoder().encode('data'));
		const capability = await loadAsyncDirectoryCapability(root);

		// Simulates `mv a/original.txt b/moved.txt && rm -rf a && touch a` landing as one
		// commit: the snapshot still has the directory `a` with `original.txt` inside, the
		// live tree now has `a` as a plain file and a brand new `b/moved.txt`.
		capability.data.dir!.a = { source: new TextEncoder().encode('replaced') };
		capability.data.dir!.b = { dir: { 'moved.txt': { source: new TextEncoder().encode('data') } } };
		const realGetOrCreateDirectory = root.getOrCreateDirectory.bind(root);
		root.getOrCreateDirectory = async (name: string) => {
			const dir = await realGetOrCreateDirectory(name);
			if (name === 'b') {
				dir.writeFile = async () => { throw new Error('disk full'); };
			}
			return dir;
		};

		const adapter = new AsyncDirectoryFilesystemAdapter();
		adapter.getRoot(capability);
		await assert.rejects(adapter.dispose(), /disk full/);
		// `a`'s directory, and its original content, must still be there: the whole commit
		// failed, so the type-changing replacement that would have destroyed it must never
		// have been applied, even though staging the replacement's own new content succeeded
		// before the unrelated `b/moved.txt` write failed.
		assert.deepEqual(await root.getDirectory('a').readFile('original.txt'), new TextEncoder().encode('data'));
	});

	it('keeps a cross-root move\'s source intact when the destination root\'s write fails', async () => {
		const source = new FakeDirectory();
		await source.writeFile('old.txt', new TextEncoder().encode('data'));
		const sourceCapability = await loadAsyncDirectoryCapability(source);
		// Simulates moving old.txt out of `source` into a different preopen entirely.
		delete sourceCapability.data.dir!['old.txt'];

		const destination = new FakeDirectory();
		const destinationCapability = await loadAsyncDirectoryCapability(destination);
		destinationCapability.data.dir!['new.txt'] = { source: new TextEncoder().encode('data') };
		destination.writeFile = async () => { throw new Error('disk full'); };

		const adapter = new AsyncDirectoryFilesystemAdapter();
		adapter.getRoot(sourceCapability);
		adapter.getRoot(destinationCapability);
		await assert.rejects(adapter.dispose(), /disk full/);
		// The whole commit failed - `old.txt` must still be in `source`, even though `source`'s
		// own write phase had nothing left to do and, without cross-root coordination, would
		// otherwise have been free to delete it independently of `destination`'s outcome.
		assert.deepEqual(await source.readFile('old.txt'), new TextEncoder().encode('data'));
	});

	it('keeps a cross-root move\'s source intact when the destination root\'s replacement install fails', async () => {
		const source = new FakeDirectory();
		await source.writeFile('old.txt', new TextEncoder().encode('data'));
		const sourceCapability = await loadAsyncDirectoryCapability(source);
		// Simulates moving old.txt out of `source` into a different preopen entirely.
		delete sourceCapability.data.dir!['old.txt'];

		const destination = new FakeDirectory();
		await destination.writeFile('b', new TextEncoder().encode('original'));
		const destinationCapability = await loadAsyncDirectoryCapability(destination);
		// Simulates `rm b && mkdir b && touch b/moved.txt` landing in the destination root as
		// part of the same commit as the move out of `source` above - the write phase (staging
		// the new directory under its own name) succeeds; only installing it at `b` fails.
		destinationCapability.data.dir!.b = { dir: { 'moved.txt': { source: new TextEncoder().encode('data') } } };
		const realGetOrCreateDirectory = destination.getOrCreateDirectory.bind(destination);
		destination.getOrCreateDirectory = async (name: string) => {
			const dir = await realGetOrCreateDirectory(name);
			if (name === 'b') {
				// Only the real target, resolved once the staged subtree is already complete
				// and being copied into place - never the staging directory itself.
				dir.writeFile = async () => { throw new Error('disk full'); };
			}
			return dir;
		};

		const adapter = new AsyncDirectoryFilesystemAdapter();
		adapter.getRoot(sourceCapability);
		adapter.getRoot(destinationCapability);
		await assert.rejects(adapter.dispose(), /disk full/);
		// The whole commit failed while *installing* the destination's replacement (after its
		// write phase already succeeded) - `old.txt` must still be in `source`, not deleted
		// just because `source`'s own install phase (with nothing to install) raced ahead of
		// `destination`'s.
		assert.deepEqual(await source.readFile('old.txt'), new TextEncoder().encode('data'));
	});

	it('waits for every root to persist before propagating one root\'s failure', async () => {
		const failing = new FakeDirectory();
		await failing.writeFile('old.txt', new TextEncoder().encode('old'));
		const failingCapability = await loadAsyncDirectoryCapability(failing);
		failingCapability.data.dir!['old.txt'] = { source: new TextEncoder().encode('new') };
		failing.writeFile = async () => { throw new Error('disk full'); };

		const slow = new FakeDirectory();
		const slowCapability = await loadAsyncDirectoryCapability(slow);
		slowCapability.data.dir!['new.txt'] = { source: new TextEncoder().encode('slow write') };
		const realWriteFile = slow.writeFile.bind(slow);
		slow.writeFile = async (name, content) => {
			await new Promise(resolve => setTimeout(resolve, 20));
			return realWriteFile(name, content);
		};

		const adapter = new AsyncDirectoryFilesystemAdapter();
		adapter.getRoot(failingCapability);
		adapter.getRoot(slowCapability);
		await assert.rejects(adapter.dispose(), /disk full/);
		// If dispose() had propagated the first failure without waiting for the slow root,
		// this would still be unwritten.
		assert.equal(new TextDecoder().decode(await slow.readFile('new.txt')), 'slow write');
	});

	it('rebaselines the snapshot after a successful flush, so reusing the same capability later does not replay an already-persisted change over an intervening host edit', async () => {
		const root = new FakeDirectory();
		await root.writeFile('a.txt', new TextEncoder().encode('original'));
		const capability = await loadAsyncDirectoryCapability(root);

		// Command 1 changes a.txt and flushes.
		const first = new AsyncDirectoryFilesystemAdapter();
		first.getRoot(capability);
		capability.data.dir!['a.txt'] = { source: new TextEncoder().encode('changed by command 1') };
		await first.dispose();
		assert.equal(new TextDecoder().decode(await root.readFile('a.txt')), 'changed by command 1');

		// Some other writer changes the host directly in between - e.g. a VS Code editor save.
		await root.writeFile('a.txt', new TextEncoder().encode('external edit'));

		// Command 2 reuses the same capability without touching a.txt at all.
		const second = new AsyncDirectoryFilesystemAdapter();
		second.getRoot(capability);
		await second.dispose();

		// The external edit must survive: command 2 never changed a.txt, and command 1's
		// change was already persisted - without rebaselining, the snapshot still says
		// a.txt was 'original', making command 1's already-persisted change look like a
		// fresh guest write and overwriting the external edit with it.
		assert.equal(new TextDecoder().decode(await root.readFile('a.txt')), 'external edit');
	});
});

describe('InMemoryDirectoryHandle', () => {
	it('rejects writing a file over an existing directory of the same name', async () => {
		const root = new InMemoryDirectoryHandle();
		await root.getOrCreateDirectory('x');
		await assert.rejects(root.writeFile('x', new TextEncoder().encode('data')));
		// The directory must still be there, not silently replaced.
		assert.deepEqual(await root.list(), [{ name: 'x', isDirectory: true }]);
	});

	it('rejects creating a directory over an existing file of the same name', async () => {
		const root = new InMemoryDirectoryHandle();
		await root.writeFile('x', new TextEncoder().encode('data'));
		await assert.rejects(root.getOrCreateDirectory('x'));
		// The file must still be there, not silently replaced.
		assert.deepEqual(await root.list(), [{ name: 'x', isDirectory: false }]);
	});
});
