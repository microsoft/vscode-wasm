/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
import assert from 'assert';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { Worker } from 'node:worker_threads';

import RIL from '../ril';
import { AsyncFunctionType, AsyncMethodType, AsyncStaticMethodType, FunctionType, Memory, MethodType, StaticMethodType, WasmContext, u32 } from '../../common/api.js';
import { processDocument } from '../../tools/wit2ts';
import type { Document } from '../../tools/wit-json';
import type { ResolvedOptions } from '../../tools/options';
import { asyncImportWorld } from './workers/asyncImportWorld';
import ts = require('typescript');

RIL.install();

function resolveOptions(outDir: string, input: string): ResolvedOptions {
	const options = {
		help: false,
		version: false,
		outDir,
		filter: undefined,
		input,
		target: 'ts' as const,
		nameStyle: 'ts' as const,
		stdin: false,
		structure: 'auto' as const,
		singleWorld: false,
		keep: { result: false, option: false, own: false, borrow: false }
	};
	return options as ResolvedOptions;
}

function dataDir(): string {
	// The compiled test lives in lib/node/test but the JSON fixtures live in src/node/test/data.
	return path.join(__dirname, '..', '..', '..', 'src', 'node', 'test', 'data');
}

function loadJson(name: string): Document {
	return JSON.parse(fs.readFileSync(path.join(dataDir(), name), 'utf8')) as Document;
}

function generate(document: Document, outDir: string, name: string): void {
	const options = resolveOptions(outDir, path.join(dataDir(), name));
	processDocument(document, options);
}

function readGenerated(outDir: string, name: string): string {
	return fs.readFileSync(path.join(outDir, name), 'utf8');
}

function withOutDir(run: (outDir: string) => void): void {
	const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wit2ts-async-'));
	try {
		run(outDir);
	} finally {
		fs.rmSync(outDir, { recursive: true, force: true });
	}
}

suite('wit2ts async component model', () => {

	suite('generator', () => {

		test('Issue #240: world with sync and async export functions generates without error', () => {
			withOutDir(outDir => {
				generate(loadJson('async-issue240.json'), outDir, 'async-issue240.json');
				const code = readGenerated(outDir, 'calculator.ts');

				// The sync function keeps its synchronous signature.
				// Note: result<u32, error-code> is lowered to u32 + a @throws tag by wit2ts.
				assert.ok(code.includes('calc: (o: Operation) => u32;'), 'sync export should remain synchronous');
				// The async function is wrapped in a Promise.
				assert.ok(code.includes('get: () => Promise<string>;'), 'async export should return Promise<string>');
			});
		});

		test('async callables use dedicated async meta model types', () => {
			withOutDir(outDir => {
				generate(loadJson('async-real.json'), outDir, 'async-real.json');
				const code = readGenerated(outDir, 'calculator.ts');

				assert.ok(code.includes('new $wcm.AsyncFunctionType<calculator.Exports[\'get\']>(\'get\', [], $wcm.wstring);'), 'async export should use AsyncFunctionType');
				assert.ok(code.includes('new $wcm.AsyncMethodType'), 'async resource method should use AsyncMethodType');
				assert.ok(code.includes('new $wcm.AsyncStaticMethodType'), 'async static method should use AsyncStaticMethodType');
				// Synchronous callables keep their existing meta model types.
				assert.ok(code.includes('new $wcm.FunctionType<calculator.Exports[\'calc\']>'), 'sync export should use FunctionType');
				assert.ok(code.includes('new $wcm.MethodType'), 'sync resource method should use MethodType');
				assert.ok(code.includes('new $wcm.StaticMethodType'), 'sync static method should use StaticMethodType');
			});
		});

		test('async resource method meta model excludes the implicit self parameter', () => {
			withOutDir(outDir => {
				generate(loadJson('async-real.json'), outDir, 'async-real.json');
				const code = readGenerated(outDir, 'calculator.ts');

				// Async method with a single parameter must have an empty meta model param list.
				assert.ok(code.includes('Engine.addMethod(\'fetch\', new $wcm.AsyncMethodType<Types.Engine.Interface[\'fetch\']>(\'[method]engine.fetch\', [], $wcm.u32));'), 'async method meta model must not contain self');
				// Async method with a business parameter keeps only the business parameter.
				const notify = code.slice(code.indexOf('Engine.addMethod(\'notify\''), code.indexOf('Engine.addMethod(\'notify\'') + 300);
				assert.ok(notify.includes('[\'msg\', $wcm.wstring]'), 'async method meta model should keep the msg parameter');
				assert.ok(!notify.includes('\'self\''), 'async method meta model must not expose the implicit self parameter');
				// The synchronous method also excludes self (existing behaviour).
				const send = code.slice(code.indexOf('Engine.addMethod(\'send\''), code.indexOf('Engine.addMethod(\'send\'') + 300);
				assert.ok(!send.includes('\'self\''), 'sync method meta model must not expose the implicit self parameter');
			});
		});

		test('comprehensive: async imports, exports, methods, statics and void returns', () => {
			withOutDir(outDir => {
				generate(loadJson('async-comprehensive.json'), outDir, 'async-comprehensive.json');
				const code = readGenerated(outDir, 'calculator.ts');

				// Interface level freestanding functions.
				assert.ok(code.includes('export type load = (name: string) => Promise<Pair>;'), 'async interface freestanding -> Promise<Pair>');
				assert.ok(code.includes('export type syncLoad = (name: string) => Pair;'), 'sync interface freestanding stays sync');

				// Resource methods.
				assert.ok(code.includes('send(msg: string): void;'), 'sync method stays sync');
				assert.ok(code.includes('fetch(): Promise<u32>;'), 'async method -> Promise<u32>');
				assert.ok(code.includes('notify(msg: string): Promise<void>;'), 'async method with void return -> Promise<void>');
				assert.ok(code.includes('create(): Promise<Engine>;'), 'async static method -> Promise<Engine>');

				// World level imports and exports.
				assert.ok(code.includes('asyncLog: (msg: string) => Promise<void>;'), 'async world import -> Promise<void>');
				assert.ok(code.includes('syncLog: (msg: string) => void;'), 'sync world import stays sync');
				assert.ok(code.includes('get: () => Promise<string>;'), 'async world export -> Promise<string>');
				assert.ok(code.includes('put: (value: u32) => Promise<void>;'), 'async world export void -> Promise<void>');
				assert.ok(code.includes('syncCalc: (a: u32) => u32;'), 'sync world export stays sync');
			});
		});

		test('world with an async import only exposes the asynchronous bind overload', () => {
			withOutDir(outDir => {
				generate(loadJson('async-real.json'), outDir, 'async-real.json');
				const code = readGenerated(outDir, 'calculator.ts');

				// The async-log import forces the async-only bind.
				assert.ok(code.includes('export function bind(service: calculator.Imports.Promisified, code: $wcm.Code, port: $wcm.RAL.ConnectionPort'), 'async imports require the async bind overload');
				// The sync bind overload must not be generated.
				assert.ok(!code.includes('export function bind(service: calculator.Imports, code: $wcm.Code, context?'), 'sync bind overload must not be generated when an async import exists');
			});
		});

		test('world with only sync functions keeps both bind overloads', () => {
			withOutDir(outDir => {
				generate(loadJson('async-sync-only.json'), outDir, 'async-sync-only.json');
				const code = readGenerated(outDir, 'calculator.ts');

				assert.ok(code.includes('export function bind(service: calculator.Imports, code: $wcm.Code, context?'), 'sync-only world keeps the sync bind overload');
				assert.ok(code.includes('export function bind(service: calculator.Imports.Promisified, code: $wcm.Code, port: $wcm.RAL.ConnectionPort'), 'sync-only world keeps the async bind overload');
			});
		});

		test('generated code for a world with only sync functions is unchanged by the async support', () => {
			withOutDir(outDir => {
				generate(loadJson('async-sync-only.json'), outDir, 'async-sync-only.json');
				const code = readGenerated(outDir, 'calculator.ts');

				// Ensure no accidental Promise wrapper on the sync export.
				assert.ok(!code.includes('calc: (o: Operation) => Promise<'), 'sync export must not be wrapped in Promise');
				// The sync-only world must not produce any async meta model types nor an
				// async-only bind overload; the async support must be a no-op for it.
				assert.ok(!code.includes('new $wcm.AsyncFunctionType'), 'sync-only world must not produce async meta model types');
				assert.ok(!code.includes('new $wcm.AsyncMethodType'), 'sync-only world must not produce async method meta model types');
				assert.ok(!code.includes('new $wcm.AsyncStaticMethodType'), 'sync-only world must not produce async static meta model types');
			});
		});

		test('async functions with result<T, E> and multiple parameters', () => {
			withOutDir(outDir => {
				generate(loadJson('async-result.json'), outDir, 'async-result.json');
				const code = readGenerated(outDir, 'calculator.ts');

				// result<u32, error-code> is lowered to u32 + @throws by wit2ts; the async wrapper wraps the lowered type.
				assert.ok(code.includes('compute: () => Promise<u32>;'), 'async result<T,E> -> Promise<T>');
				// Multiple parameters and a string result with error code.
				assert.ok(code.includes('fetchMany: (a: u32, b: u32, c: string) => Promise<string>;'), 'async multi-param result -> Promise<string>');
				// result with string error -> Promise<u32> (error lowered to throw).
				assert.ok(code.includes('logAndGet: (msg: string) => Promise<u32>;'), 'async string-error result -> Promise<u32>');
				// Ensure the async functions are not sync.
				assert.ok(!code.includes('compute: () => u32;'), 'async result must be wrapped in Promise');
			});
		});

		test('future and stream types are rejected with a precise error', () => {
			withOutDir(outDir => {
				assert.throws(
					() => generate(loadJson('async-future-stream.json'), outDir, 'async-future-stream.json'),
					(error: Error) => error.message.startsWith('The type kind \'stream\' is not supported by wit2ts. wit2ts does not implement Stream types or their runtime handle operations.'),
					'stream must fail with a precise error, not "Unknown type kind"');
				// Nothing may be written when the document is rejected.
				assert.deepStrictEqual(fs.readdirSync(outDir), [], 'no partial output may be produced');
			});
		});

		test('future and stream in a world export are rejected before any code is emitted', () => {
			withOutDir(outDir => {
				assert.throws(
					() => generate(loadJson('async-future-stream.json'), outDir, 'async-future-stream.json'),
					(error: Error) => /The type kind 'future'|The type kind 'stream'/.test(error.message));
			});
		});

		test('a filtered package ignores future/stream types of unrelated packages', () => {
			withOutDir(outDir => {
				const document = loadJson('async-future-stream-unrelated.json');
				const options = resolveOptions(outDir, path.join(dataDir(), 'async-future-stream-unrelated.json'));
				options.filter = 'wanted';
				processDocument(document, options);

				assert.deepStrictEqual(fs.readdirSync(outDir), ['selected.ts'], 'only the selected package may be emitted');
				const code = readGenerated(outDir, 'selected.ts');
				assert.ok(code.includes('calc'), 'the selected package must be generated normally');
			});
		});

		test('a filtered package still rejects future/stream dependencies of imported interfaces', () => {
			withOutDir(outDir => {
				const document = loadJson('async-future-stream-dependency.json');
				const options = resolveOptions(outDir, path.join(dataDir(), 'async-future-stream-dependency.json'));
				options.filter = 'wanted';
				assert.throws(
					() => processDocument(document, options),
					(error: Error) => error.message.startsWith('The type kind \'stream\' is not supported by wit2ts. wit2ts does not implement Stream types or their runtime handle operations.'),
					'a dependency of a selected package must still be rejected');
				assert.deepStrictEqual(fs.readdirSync(outDir), [], 'no partial output may be produced');
			});
		});

		test('a filtered package rejects future/stream types nested in its type graph', () => {
			withOutDir(outDir => {
				const document = loadJson('async-future-stream-nested.json');
				const options = resolveOptions(outDir, path.join(dataDir(), 'async-future-stream-nested.json'));
				options.filter = 'wanted';
				assert.throws(
					() => processDocument(document, options),
					(error: Error) => error.message.startsWith('The type kind \'future\' is not supported by wit2ts. wit2ts does not implement Future types or their runtime handle operations.'),
					'the type graph of a selected package must be traversed');
				assert.deepStrictEqual(fs.readdirSync(outDir), [], 'no partial output may be produced');
			});
		});

		test('async world exports with record parameters and results produce correct Promise types', () => {
			withOutDir(outDir => {
				generate(loadJson('async-direct.json'), outDir, 'async-direct.json');
				const code = readGenerated(outDir, 'calculator.ts');

				assert.ok(code.includes('asyncLog: (msg: string) => Promise<void>;'), 'async import -> Promise<void>');
				assert.ok(code.includes('get: () => Promise<string>;'), 'async export -> Promise<string>');
				assert.ok(code.includes('put: (value: u32) => Promise<void>;'), 'async export void -> Promise<void>');
				assert.ok(code.includes('compute: (p: Pair) => Promise<Pair>;'), 'async record param/result -> Promise<Pair>');
				assert.ok(code.includes('syncCalc: (a: u32) => u32;'), 'sync export stays sync');
			});
		});
	});

	suite('typed output', () => {

		/**
		 * The generated code must type-check against the shipped declarations. This
		 * catches invalid meta model types, wrong `Promisified` shapes (e.g.
		 * `Promise<Promise<T>>`) and bind overloads that do not match `WorldType`.
		 *
		 * `async-comprehensive.json` is excluded on purpose: it references an
		 * interface-defined record type (`Pair`) from the world namespace, and the
		 * existing emitter does not qualify that reference. That limitation predates
		 * the async support and is unrelated to it.
		 */
		for (const fixture of ['async-real.json', 'async-direct.json', 'async-issue240.json', 'async-result.json', 'async-sync-only.json']) {
			test(`generated TypeScript for ${fixture} type-checks`, function () {
				// The in-process TypeScript program needs more than mocha's default timeout.
				this.timeout(30000);
				withOutDir(outDir => {
					generate(loadJson(fixture), outDir, fixture);
					// `async-real.json` is the fixture with async exports and async imports
					// at both world and interface level, so the Promisified shape
					// assertions are generated for it (one await must not yield a Promise).
					const files = fixture === 'async-real.json'
						? ['calculator.ts', writeTypeAssertions(outDir, 'calculator')]
						: ['calculator.ts'];
					const errors = typeCheckGenerated(outDir, files);
					assert.deepStrictEqual(errors, [], `generated code must type-check:\n${errors.join('\n')}`);
				});
			});
		}
	});

	suite('runtime binding', () => {

		test('async export via synchronous binding returns a Promise', async () => {
			const world = {
				id: 'vscode:test/calc',
				witName: 'calc',
				exports: {
					functions: new Map<string, FunctionType>([
						['get', new AsyncFunctionType('get', [], u32Fixture())],
						['put', new AsyncFunctionType('put', [['value', u32Fixture()]], undefined)],
						// The fixture wasm exports `compute` (doubles its argument); use it
						// as the synchronous export to keep the world aligned with the module.
						['compute', new FunctionType('compute', [['a', u32Fixture()]], u32Fixture())],
					]),
				},
			};
			const module = await compileFixture();
			const api = await bindFixture(world, {}, module);

			const getResult = (api as any).get();
			assert.ok(getResult instanceof Promise, 'async export must return a Promise');
			assert.strictEqual(await getResult, 42, 'async export must resolve to the lowered value');

			const putResult = (api as any).put(5);
			assert.ok(putResult instanceof Promise, 'void async export must return a Promise');
			assert.strictEqual(await putResult, undefined, 'void async export must resolve to undefined');

			const syncResult = (api as any).compute(21);
			assert.ok(!(syncResult instanceof Promise), 'sync export must stay synchronous');
			assert.strictEqual(syncResult, 42, 'sync export must keep its value');
		});

		test('async import via synchronous binding is rejected at bind time', async () => {
			const world = {
				id: 'vscode:test/calc2',
				witName: 'calc2',
				imports: {
					functions: new Map<string, FunctionType>([
						['asyncLog', new AsyncFunctionType('async-log', [['msg', stringFixture()]], undefined)],
					]),
				},
				exports: { functions: new Map<string, FunctionType>() },
			};
			const module = await compileFixture();
			await assert.rejects(
				async () => bindFixture(world, { asyncLog: async () => { } }, module),
				/Asynchronous import 'async-log' cannot be bound synchronously/,
				'an async import must not be silently bound synchronously');
		});

		test('async resource method via synchronous binding returns a Promise', async () => {
			const method = new AsyncMethodType('[method]engine.fetch', [], u32Fixture());
			const fakeObj = { $rep: () => 1 };
			const wasmFn = () => 7;
			const context = new WasmContext.Default();
			context.initialize(Memory.Null);

			const result = method.callWasmMethod(fakeObj as any, [], wasmFn, context);
			assert.ok(result instanceof Promise, 'async method export must return a Promise');
			assert.strictEqual(await result, 7, 'async method export must resolve to the lowered value');
		});

		test('sync resource method keeps its synchronous value', () => {
			const method = new MethodType('[method]engine.sync', [], u32Fixture());
			const fakeObj = { $rep: () => 1 };
			const wasmFn = () => 7;
			const context = new WasmContext.Default();
			context.initialize(Memory.Null);

			const result = method.callWasmMethod(fakeObj as any, [], wasmFn, context);
			assert.ok(!(result instanceof Promise), 'sync method export must stay synchronous');
			assert.strictEqual(result, 7, 'sync method export must keep its value');
		});

		test('async static method via synchronous binding returns a Promise', () => {
			const method = new AsyncStaticMethodType('[static]engine.spawn', [], u32Fixture());
			const wasmFn = () => 9;
			const context = new WasmContext.Default();
			context.initialize(Memory.Null);

			const result = method.callWasm([], wasmFn, context);
			assert.ok(result instanceof Promise, 'async static method export must return a Promise');
			assert.strictEqual((result as Promise<unknown>).constructor, Promise, 'async static method export must resolve asynchronously');
		});

		test('async service method through the asynchronous path awaits the host function and strips the object handle', async () => {
			// The generated meta model only contains the business parameters; the
			// implicit WIT `self` receiver is sent as a flat object handle in front of
			// them and is stripped by callServiceAsync.
			const method = new AsyncMethodType('[method]engine.notify', [['msg', u32]], undefined);
			const received: number[] = [];
			// The wasm calls back with the object handle as the first flat parameter.
			const result = await method.callServiceAsync(
				Memory.Null,
				'notify',
				[1, 7],
				{ getResource: () => ({ notify: async (msg: number) => { received.push(msg); } }) } as any,
				{} as any);
			assert.deepStrictEqual(received, [7], 'only the business parameter may reach the host method');
			assert.strictEqual(result, undefined, 'void async method must resolve to undefined');
		});

		test('async import through the worker binding completes the full wasm/host round trip', async function () {
			this.timeout(30000);
			let notifyInvoked!: () => void;
			const invoked = new Promise<void>(resolve => { notifyInvoked = resolve; });
			let releaseHost!: () => void;
			const hostGate = new Promise<void>(resolve => { releaseHost = resolve; });
			const received: number[] = [];
			const service = {
				asyncLog: async (msg: number) => {
					received.push(msg);
					notifyInvoked();
					await hostGate;
					return msg + 1;
				}
			};
			const worker = new Worker(path.join(__dirname, 'workers', 'asyncImportWorker.js'));
			try {
				const module = await compileFixture('async-import-runtime.wasm');
				const { $main } = await import('../../common/api.js');
				const api = await $main.bind(asyncImportWorld, service, { module }, worker);

				const pending = api.trigger(41);
				assert.ok(pending instanceof Promise, 'worker-based exports must return a Promise');
				await withTimeout(invoked, 5000, 'the wasm import must reach the host service');
				assert.deepStrictEqual(received, [41], 'the lowered argument must arrive at the host function');
				releaseHost();
				assert.strictEqual(await pending, 42, 'the host Promise result must flow back through wasm');
			} finally {
				await worker.terminate();
			}
		});

		test('async import service path rejects when bound synchronously', () => {
			const func = new AsyncFunctionType('async-log', [], undefined);
			assert.throws(
				() => func.callService(() => undefined, [], new WasmContext.Default()),
				/Asynchronous import 'async-log' cannot be bound synchronously/);
		});
	});

	suite('meta model structure', () => {

		test('AsyncFunctionType is flagged as async; FunctionType is not', () => {
			assert.strictEqual(new AsyncFunctionType('f', [], undefined).isAsync, true);
			assert.strictEqual(new FunctionType('f', [], undefined).isAsync, false);
			assert.strictEqual(new AsyncMethodType('[method]r.f', [], undefined).isAsync, true);
			assert.strictEqual(new MethodType('[method]r.f', [], undefined).isAsync, false);
			assert.strictEqual(new AsyncStaticMethodType('[static]r.f', [], undefined).isAsync, true);
			assert.strictEqual(new StaticMethodType('[static]r.f', [], undefined).isAsync, false);
		});
	});
});

// --- helpers ---

function u32Fixture(): any {
	// A minimal u32-like type for the runtime tests. liftFlat consumes the first
	// flat value so that lowerReturnValue produces the value the wasm function
	// actually returned; lowerFlat pushes the argument so that the wasm function
	// receives the value passed by the test.
	return { flatTypes: [{ kind: 'i32' }], size: 4, alignment: 4, liftFlat: (_mem: any, values: any) => values.next().value, load: () => 0, lowerFlat: (result: any, _mem: any, value: any) => { result.push(value); }, store: () => { }, alloc: () => ({ ptr: 0 }) };
}

function stringFixture(): any {
	return { flatTypes: [], size: 8, alignment: 4, liftFlat: () => '', load: () => '', lowerFlat: () => { }, store: () => { }, alloc: () => ({ ptr: 0 }) };
}

async function compileFixture(name: string = 'async-runtime.wasm'): Promise<WebAssembly.Module> {
	const bits = fs.readFileSync(path.join(dataDir(), name));
	return WebAssembly.compile(bits);
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, message: string): Promise<T> {
	return new Promise<T>((resolve, reject) => {
		const handle = setTimeout(() => reject(new Error(`${message} (timeout after ${timeoutMs} ms)`)), timeoutMs);
		promise.then(
			(value) => { clearTimeout(handle); resolve(value); },
			(error) => { clearTimeout(handle); reject(error); }
		);
	});
}

async function bindFixture(world: any, service: any, module: WebAssembly.Module): Promise<any> {
	const { $main } = await import('../../common/api.js');
	return $main.bind(world, service, { module });
}

/**
 * Type-checks generated `.ts` files against the locally built package declarations.
 *
 * The generated file imports `@vscode/wasm-component-model`, which is mapped to
 * `lib/common/api.d.ts` so that the test exercises exactly the declaration file the
 * package ships (e.g. the `Imports.Promisified` / `Exports.Promisified` shapes).
 * This is the only layer that verifies generated async bindings are assignable and
 * that the Promisified types do not produce nested promises.
 */
function typeCheckGenerated(outDir: string, fileNames: string[]): string[] {
	const apiDts = path.join(__dirname, '..', '..', 'common', 'api.d.ts');
	const options: ts.CompilerOptions = {
		target: ts.ScriptTarget.ES2020,
		module: ts.ModuleKind.ESNext,
		moduleResolution: ts.ModuleResolutionKind.Bundler,
		strict: true,
		noEmit: true,
		skipLibCheck: true,
		paths: { '@vscode/wasm-component-model': [apiDts] }
	};
	const program = ts.createProgram(fileNames.map(name => path.join(outDir, name)), options);
	const diagnostics = ts.getPreEmitDiagnostics(program);
	return diagnostics.map(d => ts.flattenDiagnosticMessageText(d.messageText, '\n'));
}

/**
 * A type-level assertion file consumed by {@link typeCheckGenerated}. It checks that
 * the Promisified shapes resolve to exactly one `Promise<T>`: `await` alone cannot
 * detect `Promise<Promise<T>>` because TypeScript unwraps nested promises, so the
 * check uses exact type equality instead.
 */
function writeTypeAssertions(outDir: string, namespace: string): string {
	const content = `
import type { ${namespace} } from './calculator';

type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends (<T>() => T extends B ? 1 : 2) ? true : false;
type Assert<T extends true> = T;

// Async exports must resolve to a single Promise<T>, not Promise<Promise<T>>.
type _Get = Assert<Equal<ReturnType<${namespace}.Exports.Promisified['get']>, Promise<string>>>;
type _Put = Assert<Equal<ReturnType<${namespace}.Exports.Promisified['put']>, Promise<void>>>;
// Async imports are promisified as well; the synchronous alternative is already
// excluded by the union, so the shape must still be a single Promise.
type _AsyncLog = Assert<Equal<Awaited<ReturnType<${namespace}.Imports.Promisified['asyncLog']>>, void>>;
type _AsyncLogShape = Assert<Equal<ReturnType<${namespace}.Imports.Promisified['asyncLog']>, Promise<void>>>;

export const checked = true;
`;
	const fileName = 'type-assertions.ts';
	fs.writeFileSync(path.join(outDir, fileName), content);
	return fileName;
}
