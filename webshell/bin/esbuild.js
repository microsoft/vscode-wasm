/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
//@ts-check
const path = require('path');
const esbuild = require('esbuild');

/**
 * @typedef {import('esbuild').BuildOptions} BuildOptions
 * @typedef {import('esbuild').Plugin} Plugin
 */

// @vscode/wasm-wasi-core-preview3 only works against the browser-shaped
// filesystem/cli adapter model. @bytecodealliance/preview2-shim and
// preview3-shim export that under their "browser" condition; their "node"
// condition is a different, incompatible API for giving a native process
// direct OS access.
//
// esbuild's `conditions` option can select "browser" for a
// `platform: 'browser'` build. But for `platform: 'node'` (the desktop
// build), esbuild - like Node.js itself - always prefers "node" first,
// regardless of `conditions`.
//
// This plugin resolves both packages straight to their browser dist,
// bypassing platform-based condition selection entirely. The desktop
// build then gets the same adapter model as the web one.
/** @type Plugin */
const previewShimBrowserDistPlugin = {
	name: 'preview-shim-browser-dist',
	setup(build) {
		const packages = ['@bytecodealliance/preview2-shim', '@bytecodealliance/preview3-shim'];
		for (const pkg of packages) {
			build.onResolve({ filter: new RegExp(`^${pkg}(/.*)?$`) }, (args) => {
				const subpath = args.path.slice(pkg.length); // '' or '/sub/path'
				// `require.resolve(pkg)` picks the "node" condition's entry - that's
				// the whole problem this plugin works around. Its path is still
				// enough to find the package root, without resolving exports again.
				const entry = require.resolve(pkg, { paths: [args.resolveDir] });
				const packageRoot = entry.slice(0, entry.indexOf(`${path.sep}dist${path.sep}`));
				const file = subpath === '' ? 'index' : subpath.slice(1);
				return { path: path.join(packageRoot, 'dist', 'browser', `${file}.js`) };
			});
		}
	},
};

/** @type BuildOptions */
const sharedWebOptions = {
	bundle: true,
	external: ['vscode'],
	target: 'es2020',
	platform: 'browser',
	sourcemap: true,
	plugins: [previewShimBrowserDistPlugin],
};

/** @type BuildOptions */
const webOptions = {
	entryPoints: ['src/web/extension.ts'],
	outfile: 'dist/web/extension.js',
	format: 'cjs',
	...sharedWebOptions,
};

/** @type BuildOptions */
const sharedDesktopOptions = {
	bundle: true,
	external: ['vscode'],
	target: 'es2020',
	platform: 'node',
	sourcemap: true,
	plugins: [previewShimBrowserDistPlugin],
};

/** @type BuildOptions */
const desktopOptions = {
	entryPoints: ['src/desktop/extension.ts'],
	outfile: 'dist/desktop/extension.js',
	format: 'cjs',
	...sharedDesktopOptions,
};

function createContexts() {
	return Promise.all([
		esbuild.context(webOptions),
		esbuild.context(desktopOptions),
	]);
}

createContexts().then(contexts => {
	if (process.argv[2] === '--watch') {
		const promises = [];
		for (const context of contexts) {
			promises.push(context.watch());
		}
		return Promise.all(promises).then(() => { return undefined; });
	} else {
		const promises = [];
		for (const context of contexts) {
			promises.push(context.rebuild());
		}
		Promise.all(promises).then(async () => {
			for (const context of contexts) {
				await context.dispose();
			}
		}).then(() => { return undefined; }).catch(console.error);
	}
}).catch(console.error);
