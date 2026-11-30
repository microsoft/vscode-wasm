/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { Extension, extensions as Extensions } from 'vscode';

export type { WebShellApi } from './api';
export type { CommandHandler, HandlerTarget } from './types';

import type { WebShellApi } from './api';

interface ApiLoader {
	load(apiVersion?: number): WebShellApi;
}

/**
 * Loads the Webshell extension's public API, the same way
 * `@vscode/wasm-wasi/v1`'s `Wasm` namespace loads `wasm-wasi-core`'s.
 */
export namespace WebShell {
	let $promise: Promise<WebShellApi> | undefined;

	export async function load(): Promise<WebShellApi> {
		if ($promise !== undefined) {
			return $promise;
		}
		const webshellExt = Extensions.getExtension<ApiLoader>('ms-vscode.webshell');
		if (webshellExt === undefined) {
			throw new Error(`Unable to load Webshell extension.`);
		}
		$promise = doLoad(webshellExt);
		return $promise;
	}

	async function doLoad(webshellExt: Extension<ApiLoader>): Promise<WebShellApi> {
		const loader = await webshellExt.activate();
		return loader.load(1);
	}
}
