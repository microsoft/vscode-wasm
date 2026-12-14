/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
//@ts-check
const esbuild = require('esbuild');

/**
 * @typedef {import('esbuild').BuildOptions} BuildOptions
 */

/** @type BuildOptions */
const sharedWebOptions = {
	bundle: true,
	external: ['vscode'],
	target: 'es2020',
	platform: 'browser',
	sourcemap: true,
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
};

/** @type BuildOptions */
const desktopOptions = {
	entryPoints: ['src/desktop/extension.ts'],
	outfile: 'dist/desktop/extension.js',
	format: 'cjs',
	...sharedDesktopOptions,
};

/**
 * Bundled for other extensions to import as `webshell/client` (the `./client` export in
 * package.json). It only uses `vscode` APIs, so one neutral bundle covers desktop and web hosts.
 */
/** @type BuildOptions */
const clientOptions = {
	entryPoints: ['src/common/client.ts'],
	outfile: 'dist/client.js',
	format: 'cjs',
	bundle: true,
	external: ['vscode'],
	target: 'es2020',
	platform: 'neutral',
	sourcemap: true,
};

/**
 * Bundled for other extensions to import as `webshell/stdio` (the `./stdio` export in
 * package.json). No `vscode` API usage at all, so this one bundle covers desktop and web hosts.
 */
/** @type BuildOptions */
const stdioOptions = {
	entryPoints: ['src/common/stdio.ts'],
	outfile: 'dist/stdio.js',
	format: 'cjs',
	bundle: true,
	target: 'es2020',
	platform: 'neutral',
	sourcemap: true,
};

function createContexts() {
	return Promise.all([
		esbuild.context(webOptions),
		esbuild.context(desktopOptions),
		esbuild.context(clientOptions),
		esbuild.context(stdioOptions),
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
