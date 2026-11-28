import { strict as assert } from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import { describe, it } from 'mocha';

import { createWasiPreview3ImportScope, runPreview3Command } from '../index.js';
import type { Preview3ComponentFactory } from '../index.js';

import { InMemoryFilesystemAdapter } from '@bytecodealliance/preview2-shim/filesystem';

// Runs the Webshell's real wasip3 coreutils component, not a hand-written
// fixture. This proves the package's import scope satisfies what that
// binary actually imports: it mixes wasi 0.3 interfaces with wasi 0.2
// compat ones (stderr, io/error, io/streams, random/random). These
// collapse to the same unversioned import name within one core module.
//
// The transpiled output is not built automatically; run
// test/fixtures/build-coreutils.sh first (requires network access for `npx
// jco`). The suite skips itself when that output is missing.
//
// Must run with fixtures/browser-conditions-loader.mjs and
// --experimental-wasm-jspi; see smoke.test.ts and the package's test script.
describe('Webshell coreutils (wasip3)', () => {
	const wasmDir = path.join(process.cwd(), 'src/common/test/fixtures/coreutils-wasm');
	const componentPath = path.join(wasmDir, 'coreutils.js');

	async function run(args: string[], preopens: Record<string, unknown>): Promise<{ exitCode: number; stdout: string; stderr: string }> {
		const component = await import(componentPath) as Preview3ComponentFactory<Record<string, unknown>>;

		let stdout = '';
		let stderr = '';
		const scope = createWasiPreview3ImportScope({
			cli: {
				arguments: args,
				environment: {},
				initialCwd: '/',
				stdin: { blockingRead: () => new Uint8Array() },
				stdout: { write: (buffer: Uint8Array) => { stdout += Buffer.from(buffer).toString('utf8'); } },
				stderr: { write: (buffer: Uint8Array) => { stderr += Buffer.from(buffer).toString('utf8'); } }
			},
			filesystem: {
				adapter: new InMemoryFilesystemAdapter(),
				preopens
			}
		});

		const exitCode = await runPreview3Command(
			component,
			(name: string) => WebAssembly.compile(fs.readFileSync(path.join(wasmDir, name))),
			() => scope
		);

		return { exitCode, stdout, stderr };
	}

	before(function () {
		if (!fs.existsSync(componentPath)) {
			this.skip();
		}
	});

	it('echoes its arguments', async () => {
		const result = await run(['echo', 'hello', 'preview3'], {});
		assert.equal(result.exitCode, 0);
		assert.equal(result.stdout, 'hello preview3\n');
	});

	it('lists and reads files through the filesystem adapter', async () => {
		const preopens = { '/': { dir: { 'hello.txt': { source: 'hi from fs\n' } } } };

		const listing = await run(['ls', '/'], preopens);
		assert.equal(listing.exitCode, 0);
		assert.equal(listing.stdout, 'hello.txt\n');

		const contents = await run(['cat', '/hello.txt'], preopens);
		assert.equal(contents.exitCode, 0);
		assert.equal(contents.stdout, 'hi from fs\n');
	});
});
