import { strict as assert } from 'assert';
import { describe, it } from 'mocha';

import { AsyncDirectoryFilesystemAdapter, loadAsyncDirectoryCapability } from '../asyncDirectoryFilesystem.js';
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
});
