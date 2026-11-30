import { strict as assert } from 'assert';
import { describe, it } from 'mocha';

import { InMemoryFilesystemAdapter } from '@bytecodealliance/preview2-shim/filesystem';

import { createWasiPreview2ImportScope, runPreview2Component } from '../preview2.js';
import type { Preview2ComponentFactory, Preview2ImportScope } from '../preview2.js';

describe('WASI Preview 2 compatibility runtime', () => {
	function fakeScope<TImports extends object>(imports: TImports, onDispose?: () => void): () => Preview2ImportScope<TImports> {
		return () => ({ imports, dispose: () => { onDispose?.(); } });
	}

	it('keeps the import scope alive while `use` runs, and disposes after', async () => {
		const events: string[] = [];
		const factory: Preview2ComponentFactory<object, { greet(): string }> = {
			instantiate: async () => ({ greet: () => 'hi' })
		};

		const result = await runPreview2Component(
			factory,
			async () => new WebAssembly.Module(new Uint8Array()),
			fakeScope({}, () => events.push('disposed')),
			(exports) => {
				events.push('use-start');
				const greeting = exports.greet();
				events.push('use-end');
				return greeting;
			}
		);

		assert.equal(result, 'hi');
		assert.deepEqual(events, ['use-start', 'use-end', 'disposed']);
	});

	it('disposes the import scope even when `use` throws', async () => {
		let disposed = false;
		const failure = new Error('use failed');
		const factory: Preview2ComponentFactory<object, object> = {
			instantiate: async () => ({})
		};

		await assert.rejects(
			runPreview2Component(
				factory,
				async () => new WebAssembly.Module(new Uint8Array()),
				fakeScope({}, () => { disposed = true; }),
				() => { throw failure; }
			),
			failure
		);
		assert.equal(disposed, true);
	});

	it('disposes the import scope even when `instantiate` throws', async () => {
		let disposed = false;
		const failure = new Error('instantiate failed');
		const factory: Preview2ComponentFactory<object, object> = {
			instantiate: async () => { throw failure; }
		};

		await assert.rejects(
			runPreview2Component(
				factory,
				async () => new WebAssembly.Module(new Uint8Array()),
				fakeScope({}, () => { disposed = true; }),
				() => undefined
			),
			failure
		);
		assert.equal(disposed, true);
	});

	it('does not serialize concurrent invocations, unlike the Preview 3 CLI singleton', async () => {
		// preview3-shim's CLI imports are process-wide singletons, so
		// runPreview3Command must queue overlapping calls (see
		// runner.test.ts's "serializes processes" test). preview2-shim's
		// createCli/createFilesystem return isolated instances per call, so
		// runPreview2Component has no equivalent queue - both scopes are
		// created up front, not one after the other.
		const events: string[] = [];
		let releaseFirst: () => void = () => undefined;
		const firstRun = new Promise<void>(resolve => { releaseFirst = resolve; });
		const factory = (run: () => Promise<void>): Preview2ComponentFactory<object, { run(): Promise<void> }> => ({
			instantiate: async () => ({ run })
		});
		const createScope = (name: string) => fakeScope({}, () => events.push(`disposed-${name}`));

		const first = runPreview2Component(
			factory(async () => { events.push('run-first-start'); await firstRun; events.push('run-first-end'); }),
			async () => new WebAssembly.Module(new Uint8Array()),
			(() => { events.push('scope-first'); return createScope('first')(); }),
			(exports) => exports.run()
		);
		const second = runPreview2Component(
			factory(async () => { events.push('run-second'); }),
			async () => new WebAssembly.Module(new Uint8Array()),
			(() => { events.push('scope-second'); return createScope('second')(); }),
			(exports) => exports.run()
		);

		await new Promise(resolve => setTimeout(resolve, 0));
		// Both scopes are created back to back - calling `createImports()` is
		// the first thing each invocation does, before either `run` starts -
		// and the second invocation runs to completion while the first is
		// still waiting on `firstRun`. Neither queued behind the other, unlike
		// the Preview 3 case.
		assert.deepEqual(events, ['scope-first', 'scope-second', 'run-first-start', 'run-second', 'disposed-second']);
		releaseFirst();
		await Promise.all([first, second]);
		assert.deepEqual(events, ['scope-first', 'scope-second', 'run-first-start', 'run-second', 'disposed-second', 'run-first-end', 'disposed-first']);
	});

	it('creates a working wasip2 import scope backed by a real preview2-shim filesystem', async () => {
		const preopens = { '/': { dir: { 'hello.txt': { source: 'hi from fs\n' } } } };
		let stdout = '';
		const scope = createWasiPreview2ImportScope({
			cli: {
				arguments: ['hello'],
				environment: {},
				initialCwd: '/',
				stdin: { blockingRead: () => new Uint8Array() },
				stdout: { write: (buffer: Uint8Array) => { stdout += Buffer.from(buffer).toString('utf8'); } },
				stderr: { write: () => undefined }
			},
			filesystem: { adapter: new InMemoryFilesystemAdapter(), preopens }
		});

		// wasip2-only interfaces that don't exist in the Preview 3 import
		// scope (see index.ts's createWasiPreview3ImportScope) - proves this
		// is really the wasip2 shape, not a relabeled Preview 3 one.
		assert.ok('wasi:io/poll' in scope.imports);
		assert.ok('wasi:clocks/wall-clock' in scope.imports);
		assert.ok('wasi:sockets/tcp' in scope.imports);
		// No version-suffixed duplicate keys: preview2.ts never builds a
		// versionedImports object the way index.ts's Preview 3 scope does.
		assert.equal('wasi:cli/environment@0.2.12' in scope.imports, false);

		const filesystemImports = scope.imports['wasi:filesystem/preopens'] as { getDirectories(): [unknown, string][] };
		const dirs = filesystemImports.getDirectories();
		assert.deepEqual(dirs.map(([, path]) => path), ['/']);

		await scope.dispose();
		assert.equal(stdout, '');
	});
});
