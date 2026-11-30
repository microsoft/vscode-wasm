import { strict as assert } from 'assert';
import { describe, it } from 'mocha';

import { runPreview3Command } from '../index.js';
import type { Preview3ComponentFactory } from '../index.js';

describe('WASI Preview 3 runtime', () => {
	class TestComponentExit extends Error {
		public readonly exitError = true;
		public readonly code = 7;
	}

	it('returns zero when a command completes', async () => {
		const factory: Preview3ComponentFactory<object> = {
			instantiate: async () => ({ run: { run: async () => undefined } })
		};

		const exitCode = await runPreview3Command(factory, async () => new WebAssembly.Module(new Uint8Array()), () => ({
			imports: {},
			dispose: () => undefined
		}));

		assert.equal(exitCode, 0);
	});

	it('returns the component exit code and disposes imports', async () => {
		let disposed = false;
		const factory: Preview3ComponentFactory<object> = {
			instantiate: async () => ({
				run: {
					run: async () => {
						throw new TestComponentExit();
					}
				}
			})
		};

		const exitCode = await runPreview3Command(factory, async () => new WebAssembly.Module(new Uint8Array()), () => ({
			imports: {},
			dispose: () => { disposed = true; }
		}));

		assert.equal(exitCode, 7);
		assert.equal(disposed, true);
	});

	it('propagates component failures and disposes imports', async () => {
		const failure = new Error('component failed');
		let disposed = false;
		const factory: Preview3ComponentFactory<object> = {
			instantiate: async () => ({
				run: {
					run: async () => {
						throw failure;
					}
				}
			})
		};

		await assert.rejects(
			runPreview3Command(factory, async () => new WebAssembly.Module(new Uint8Array()), () => ({
				imports: {},
				dispose: () => { disposed = true; }
			})),
			failure
		);
		assert.equal(disposed, true);
	});

	it('serializes processes that share the shim CLI imports', async () => {
		const events: string[] = [];
		let releaseFirst: () => void = () => undefined;
		const firstRun = new Promise<void>(resolve => { releaseFirst = resolve; });
		const createFactory = (run: () => Promise<void>): Preview3ComponentFactory<object> => ({
			instantiate: async () => ({ run: { run } })
		});
		const createScope = (name: string) => () => {
			events.push(`scope-${name}`);
			return { imports: {}, dispose: () => undefined };
		};

		const first = runPreview3Command(createFactory(async () => {
			events.push('run-first-start');
			await firstRun;
			events.push('run-first-end');
		}), async () => new WebAssembly.Module(new Uint8Array()), createScope('first'));
		const second = runPreview3Command(createFactory(async () => {
			events.push('run-second');
		}), async () => new WebAssembly.Module(new Uint8Array()), createScope('second'));

		await new Promise(resolve => setTimeout(resolve, 0));
		assert.deepEqual(events, ['scope-first', 'run-first-start']);
		releaseFirst();
		await Promise.all([first, second]);
		assert.deepEqual(events, ['scope-first', 'run-first-start', 'run-first-end', 'scope-second', 'run-second']);
	});

	it('frees the queue when a hung command is aborted and rejects commands cancelled while queued', async () => {
		const loader = async () => new WebAssembly.Module(new Uint8Array());
		const never: Preview3ComponentFactory<object> = {
			instantiate: async () => ({ run: { run: () => new Promise<void>(() => undefined) } })
		};
		const quick: Preview3ComponentFactory<object> = {
			instantiate: async () => ({ run: { run: async () => undefined } })
		};
		const scope = () => ({ imports: {}, dispose: () => undefined });
		const hung = new AbortController();
		const first = runPreview3Command(never, loader, scope, { signal: hung.signal });
		const cancelled = new AbortController();
		const second = runPreview3Command(quick, loader, scope, { signal: cancelled.signal });
		cancelled.abort();
		await assert.rejects(second);
		const third = runPreview3Command(quick, loader, scope);
		hung.abort();
		await assert.rejects(first);
		assert.equal(await third, 0);
	}).timeout(10000);

	it('reports a failed dispose when the command itself succeeded', async () => {
		const factory: Preview3ComponentFactory<object> = {
			instantiate: async () => ({ run: { run: async () => undefined } })
		};
		await assert.rejects(runPreview3Command(factory, async () => new WebAssembly.Module(new Uint8Array()), () => ({
			imports: {},
			dispose: () => { throw new Error('flush failed'); }
		})), /flush failed/);
	});
});
