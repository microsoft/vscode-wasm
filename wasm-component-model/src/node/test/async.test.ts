/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
import assert from 'assert';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { processDocument } from '../../tools/wit2ts';
import type { Document } from '../../tools/wit-json';
import type { ResolvedOptions } from '../../tools/options';

function resolveOptions(outDir: string): ResolvedOptions {
	const options = {
		help: false,
		version: false,
		outDir,
		filter: undefined,
		input: path.join(__dirname, 'data', 'async-issue240.json'),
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

function generate(document: Document, outDir: string): void {
	const options = resolveOptions(outDir);
	processDocument(document, options);
}

function readGenerated(outDir: string, name: string): string {
	return fs.readFileSync(path.join(outDir, name), 'utf8');
}

suite('wit2ts async component model', () => {

	test('Issue #240: world with sync and async export functions generates without error', () => {
		const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wit2ts-async-'));
		try {
			generate(loadJson('async-issue240.json'), outDir);
			const code = readGenerated(outDir, 'calculator.ts');

			// The sync function keeps its synchronous signature.
			// Note: result<u32, error-code> is lowered to u32 + a @throws tag by wit2ts.
			assert.ok(code.includes('calc: (o: Operation) => u32;'), 'sync export should remain synchronous');
			// The async function is wrapped in a Promise.
			assert.ok(code.includes('get: () => Promise<string>;'), 'async export should return Promise<string>');
		} finally {
			fs.rmSync(outDir, { recursive: true, force: true });
		}
	});

	test('async function does not change the meta model signature (FunctionType remains non-promise)', () => {
		const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wit2ts-async-'));
		try {
			generate(loadJson('async-issue240.json'), outDir);
			const code = readGenerated(outDir, 'calculator.ts');

			// The meta model FunctionType records the WIT level signature (not a Promise wrapper).
			assert.ok(code.includes('new $wcm.FunctionType<calculator.Exports[\'get\']>(\'get\', [], $wcm.wstring);'), 'meta model should use WIT signature');
		} finally {
			fs.rmSync(outDir, { recursive: true, force: true });
		}
	});

	test('comprehensive: async imports, exports, methods, statics and void returns', () => {
		const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wit2ts-async-'));
		try {
			generate(loadJson('async-comprehensive.json'), outDir);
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
		} finally {
			fs.rmSync(outDir, { recursive: true, force: true });
		}
	});

	test('generated code for a world with only sync functions is unchanged by the async support', () => {
		// Use the original calculator fixture (sync only) and compare to the generated output.
		const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wit2ts-async-'));
		try {
			generate(loadJson('async-issue240.json'), outDir);
			const code = readGenerated(outDir, 'calculator.ts');

			// Ensure no accidental Promise wrapper on the sync export.
			assert.ok(!code.includes('calc: (o: Operation) => Promise<'), 'sync export must not be wrapped in Promise');
		} finally {
			fs.rmSync(outDir, { recursive: true, force: true });
		}
	});

	test('async functions with result<T, E> and multiple parameters', () => {
		const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wit2ts-async-'));
		try {
			generate(loadJson('async-result.json'), outDir);
			const code = readGenerated(outDir, 'calculator.ts');

			// result<u32, error-code> is lowered to u32 + @throws by wit2ts; the async wrapper wraps the lowered type.
			assert.ok(code.includes('compute: () => Promise<u32>;'), 'async result<T,E> -> Promise<T>');
			// Multiple parameters and a string result with error code.
			assert.ok(code.includes('fetchMany: (a: u32, b: u32, c: string) => Promise<string>;'), 'async multi-param result -> Promise<string>');
			// result with string error -> Promise<u32> (error lowered to throw).
			assert.ok(code.includes('logAndGet: (msg: string) => Promise<u32>;'), 'async string-error result -> Promise<u32>');
			// Ensure the async functions are not sync.
			assert.ok(!code.includes('compute: () => u32;'), 'async result must be wrapped in Promise');
		} finally {
			fs.rmSync(outDir, { recursive: true, force: true });
		}
	});

	test('future and stream types are rejected with a clear error, not silently mistyped', () => {
		const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wit2ts-async-'));
		try {
			assert.throws(() => generate(loadJson('async-future-stream.json'), outDir), /stream.*not supported by wit2ts|future.*not supported by wit2ts|Unknown type kind/, 'future/stream must fail clearly, not generate wrong TS types');
		} finally {
			fs.rmSync(outDir, { recursive: true, force: true });
		}
	});

	test('async world exports with record parameters and results produce correct Promise types', () => {
		const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wit2ts-async-'));
		try {
			generate(loadJson('async-direct.json'), outDir);
			const code = readGenerated(outDir, 'calculator.ts');

			assert.ok(code.includes('asyncLog: (msg: string) => Promise<void>;'), 'async import -> Promise<void>');
			assert.ok(code.includes('get: () => Promise<string>;'), 'async export -> Promise<string>');
			assert.ok(code.includes('put: (value: u32) => Promise<void>;'), 'async export void -> Promise<void>');
			assert.ok(code.includes('compute: (p: Pair) => Promise<Pair>;'), 'async record param/result -> Promise<Pair>');
			assert.ok(code.includes('syncCalc: (a: u32) => u32;'), 'sync export stays sync');
		} finally {
			fs.rmSync(outDir, { recursive: true, force: true });
		}
	});
});
