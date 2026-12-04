import { strict as assert } from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import { pathToFileURL } from 'node:url';
import { describe, it } from 'mocha';

import { createWasiPreview3ImportScope, runPreview3Command } from '../index.js';
import type { Preview3ComponentFactory } from '../index.js';

import { InMemoryFilesystemAdapter } from '@bytecodealliance/preview2-shim/filesystem';

// Runs a real `wasm32-wasip3` component end to end, exercising the JCO
// transpile output and the preview3-shim imports together. This catches
// regressions that fake factories in runner.test.ts cannot, such as
// bytecodealliance/jco#1898 (generated stdout path crashed at runtime).
//
// The fixture at test/fixtures/hello is not built automatically; run
// test/fixtures/build.sh first, which requires the wasm32-wasip3 Rust
// target and network access for `npx jco`. The suite skips itself when
// the build output is missing.
//
// This suite must run with fixtures/browser-conditions-loader.mjs registered
// (see the package's test script), which makes Node resolve the shim
// packages' browser dist instead of their Node-only dist. Plain Node always
// wins their "node" export condition, which has no stream/filesystem
// adapters.
describe('WASI Preview 3 smoke test', () => {
	const wasmDir = path.join(process.cwd(), 'src/common/preview3/test/fixtures/hello/wasm');
	const componentPath = path.join(wasmDir, 'p3hello.js');

	it('runs a transpiled component and captures its stdout', async function () {
		if (!fs.existsSync(componentPath)) {
			this.skip();
			return;
		}

		// A drive-letter path (e.g. `C:\...`) built on Windows is not a valid URL scheme, which
		// a bare dynamic `import()` requires - convert through `pathToFileURL` first so this
		// works on every platform the fixture can be built on.
		const component = await import(pathToFileURL(componentPath).href) as Preview3ComponentFactory<Record<string, unknown>>;

		let output = '';
		const scope = createWasiPreview3ImportScope({
			cli: {
				arguments: [],
				environment: {},
				initialCwd: '/',
				stdin: { blockingRead: () => new Uint8Array() },
				stdout: { write: (buffer: Uint8Array) => { output += Buffer.from(buffer).toString('utf8'); } },
				stderr: { write: () => undefined }
			},
			filesystem: {
				adapter: new InMemoryFilesystemAdapter(),
				preopens: {}
			}
		});

		const exitCode = await runPreview3Command(
			component,
			(name: string) => {
				const filePath = path.join(wasmDir, name);
				return WebAssembly.compile(fs.readFileSync(filePath));
			},
			() => scope
		);

		assert.equal(exitCode, 0);
		assert.equal(output, 'hello from preview3\n');
	});
});
