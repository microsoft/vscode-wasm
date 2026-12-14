/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import type { Stdio, WasmPseudoterminal } from '@vscode/wasm-wasi/v1';

export function writeTo(stdio: Stdio, sink: 'out' | 'err'): (buffer: Uint8Array) => void {
	return (buffer: Uint8Array): void => {
		const descriptor = stdio[sink];
		if (descriptor === undefined || descriptor.kind !== 'terminal') {
			return;
		}
		void descriptor.terminal.write(buffer);
	};
}

// `readline()` throws when a read is already pending. A command can finish (or be aborted)
// without ever consuming its own pending read - a component dropping its stdin stream on exit
// settles only the guest's view of that read, not this host call - so the *next* reader, shell
// prompt or next command alike, must transparently pick up that same still-pending read instead
// of starting a new one and hitting that error. Stored on the terminal itself under a global
// symbol, rather than a module-local WeakMap, so this still works when a contributed command
// goes through its own separately bundled copy of this module.
const pendingLineKey = Symbol.for('vscode-wasm-webshell.pendingLine');

type TerminalWithPendingLine = WasmPseudoterminal & { [pendingLineKey]?: Promise<string> };

export function nextLine(terminal: WasmPseudoterminal): Promise<string> {
	const holder = terminal as TerminalWithPendingLine;
	let pending = holder[pendingLineKey];
	if (pending === undefined) {
		pending = terminal.readline().finally(() => delete holder[pendingLineKey]);
		holder[pendingLineKey] = pending;
	}
	return pending;
}
