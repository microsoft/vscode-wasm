/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import type { Stdio } from '@vscode/wasm-wasi/v1';

export function writeTo(stdio: Stdio, sink: 'out' | 'err'): (buffer: Uint8Array) => void {
	return (buffer: Uint8Array): void => {
		const descriptor = stdio[sink];
		if (descriptor === undefined || descriptor.kind !== 'terminal') {
			return;
		}
		void descriptor.terminal.write(buffer);
	};
}
