/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
import { ExtensionContext, Uri, workspace } from 'vscode';

import type { Stdio, WasmPseudoterminal } from '@vscode/wasm-wasi/v1';

import RAL from './ral';
import { HandlerTarget } from './types';
import { VscodeDirectoryHandle } from './wasip3Filesystem';

import type {
	AsyncDirectoryCapability,
	CoreModuleLoader,
	Preview3ComponentFactory
} from '@vscode/wasm-wasi-core-preview3';

const WORKSPACE_MOUNT_POINT = '/workspace';

/**
 * Commands dispatched through the busybox-style wasip3 coreutils component,
 * and whether each needs the workspace filesystem mounted.
 *
 * `ls`/`dir`/`vdir` also get `cwd` appended when called with no path
 * argument.
 */
const COMMANDS: Record<string, { filesystem: boolean; addCwd: boolean }> = {
	basenc: { filesystem: true, addCwd: false },
	cat: { filesystem: true, addCwd: false },
	comm: { filesystem: true, addCwd: false },
	cp: { filesystem: true, addCwd: false },
	date: { filesystem: false, addCwd: false },
	dir: { filesystem: true, addCwd: true },
	echo: { filesystem: false, addCwd: false },
	expand: { filesystem: true, addCwd: false },
	factor: { filesystem: false, addCwd: false },
	head: { filesystem: true, addCwd: false },
	ls: { filesystem: true, addCwd: true },
	mkdir: { filesystem: true, addCwd: false },
	mv: { filesystem: true, addCwd: false },
	printenv: { filesystem: false, addCwd: false },
	realpath: { filesystem: true, addCwd: false },
	rm: { filesystem: true, addCwd: false },
	rmdir: { filesystem: true, addCwd: false },
	sleep: { filesystem: false, addCwd: false },
	tail: { filesystem: true, addCwd: false },
	touch: { filesystem: true, addCwd: false },
	unexpand: { filesystem: true, addCwd: false },
	unlink: { filesystem: true, addCwd: false },
	vdir: { filesystem: true, addCwd: true },
	wc: { filesystem: true, addCwd: false }
};

/** Commands that fall back to reading stdin when given no file operand (standard Unix convention). */
const STDIN_CAPABLE = new Set(['basenc', 'cat', 'comm', 'expand', 'head', 'tail', 'unexpand', 'wc']);

/**
 * Runs the Webshell's coreutils as a wasip3 component through
 * `@vscode/wasm-wasi-core-preview3`.
 *
 * `createWasiPreview3ImportScope`'s `stdin.blockingRead` is declared as
 * synchronous, but its real caller (preview3-shim's `pull()`) awaits it.
 * An async function reading from `WasmPseudoterminal.readline()` works
 * correctly as a result. It never starves the event loop a pending
 * stdout write needs to deliver its bytes.
 *
 * An earlier version of this file bridged stdin with a thread-blocking
 * `Atomics.wait` instead, to satisfy what looked like a hard synchronous
 * contract. That stalled writes until the next read resolved. See
 * `.agents/` for the full writeup.
 *
 * Known limitations, inherited from `WasmPseudoterminal`'s API rather than
 * fixable here:
 * - `readline()` resolving with `''` is ambiguous between "stdin is closed"
 *   and "the user pressed Enter on an empty line" - both are treated as EOF.
 * - Pressing Ctrl+D while a read is pending with nothing typed can hang in
 *   `WasmPseudoterminalImpl` (a `wasm-wasi-core` bug); Ctrl+C is a reliable
 *   fallback here to unblock a stuck read.
 */
export class CoreUtils {

	private readonly context: ExtensionContext;
	private coreUtils: Promise<Preview3ComponentFactory<Record<string, unknown>>> | undefined;

	constructor(context: ExtensionContext) {
		this.context = context;
	}

	public contributeHandlers(target: HandlerTarget): void {
		for (const [name, { filesystem, addCwd }] of Object.entries(COMMANDS)) {
			target.registerCommandHandler(name, async (command, args, cwd, stdio) => {
				return this.execute(command, args, cwd, filesystem, addCwd, stdio);
			});
		}
	}

	private async getCoreUtils(): Promise<Preview3ComponentFactory<Record<string, unknown>>> {
		if (this.coreUtils === undefined) {
			const uri = Uri.joinPath(this.context.extensionUri, 'wasm', 'coreutils-preview3', 'coreutils.js');
			// A template, not a literal. This avoids tsc requiring the
			// generated module (gitignored, built on demand - see
			// bin/build-coreutils-preview3.sh) to exist just to typecheck
			// this file.
			this.coreUtils = import(`${uri.toString()}`);
		}
		return this.coreUtils;
	}

	private getCoreModuleLoader(): CoreModuleLoader {
		const extensionUri = this.context.extensionUri;
		return (name: string) => RAL().webAssembly.compile(Uri.joinPath(extensionUri, 'wasm', 'coreutils-preview3', name));
	}

	private async execute(command: string, args: string[], cwd: string, needsFilesystem: boolean, addCwd: boolean, stdio: Stdio): Promise<number> {
		const { createWasiPreview3ImportScope, runPreview3Command, AsyncDirectoryFilesystemAdapter, loadAsyncDirectoryCapability } =
			await import('@vscode/wasm-wasi-core-preview3');

		let newArgs = args;
		let fileFound = false;
		if (needsFilesystem) {
			const path = RAL().path;
			newArgs = args.map(arg => {
				if (arg.startsWith('-')) {
					return arg;
				}
				fileFound = true;
				return path.isAbsolute(arg) ? arg : path.join(cwd, arg);
			});
			if (!fileFound && addCwd) {
				newArgs = [...newArgs, cwd];
			}
		}
		newArgs = [command, ...newArgs];

		const preopens: Record<string, AsyncDirectoryCapability> = {};
		if (needsFilesystem) {
			const workspaceFolder = workspace.workspaceFolders?.[0];
			if (workspaceFolder !== undefined) {
				preopens[WORKSPACE_MOUNT_POINT] = await loadAsyncDirectoryCapability(new VscodeDirectoryHandle(workspaceFolder.uri));
			}
		}

		const stdioIn = stdio.in;
		const terminal = STDIN_CAPABLE.has(command) && !fileFound && stdioIn?.kind === 'terminal' ? stdioIn.terminal : undefined;

		const component = await this.getCoreUtils();
		return runPreview3Command(
			component,
			this.getCoreModuleLoader(),
			() => createWasiPreview3ImportScope({
				cli: {
					arguments: newArgs,
					environment: {},
					// Deliberately not the shell's cwd. When a component's initial
					// cwd exactly equals a preopen's mount name, path resolution
					// breaks even for absolute paths under it. We already resolve
					// relative arguments to absolute ones above, so the guest
					// never needs its own cwd for that.
					initialCwd: '/',
					stdin: { blockingRead: terminal !== undefined ? readlineFrom(terminal) : () => new Uint8Array() },
					stdout: { write: writeTo(stdio, 'out') },
					stderr: { write: writeTo(stdio, 'err') }
				},
				filesystem: {
					adapter: new AsyncDirectoryFilesystemAdapter(),
					preopens
				}
			})
		);
	}
}

function writeTo(stdio: Stdio, sink: 'out' | 'err'): (buffer: Uint8Array) => void {
	return (buffer: Uint8Array): void => {
		const descriptor = stdio[sink];
		if (descriptor === undefined || descriptor.kind !== 'terminal') {
			return;
		}
		void descriptor.terminal.write(buffer);
	};
}

/** A `blockingRead` that reads one line at a time from a real terminal. */
function readlineFrom(terminal: WasmPseudoterminal): () => Promise<Uint8Array> {
	return async () => {
		// WasmPseudoterminalImpl's readline() already resolves on Ctrl+C, but
		// treats it as submitting an empty line rather than ending input.
		// Racing our own listener lets Ctrl+C end input instead. That also
		// gives a reliable fallback to unblock a stuck read - see the class
		// comment's note on Ctrl+D handling.
		let ctrlCSubscription: { dispose(): void } | undefined;
		const ctrlC = new Promise<string>(resolve => {
			ctrlCSubscription = terminal.onDidCtrlC(() => resolve(''));
		});
		const line = await Promise.race([terminal.readline(), ctrlC]);
		ctrlCSubscription?.dispose();
		if (line === '') {
			throw { tag: 'closed' };
		}
		// WasmPseudoterminalImpl.readline() inconsistently includes the
		// trailing newline. It depends on whether the line was already
		// buffered, or the read was still pending when Enter was pressed.
		// Normalize rather than always appending one - that would double it.
		const normalized = line.endsWith('\n') ? line : `${line}\n`;
		return new TextEncoder().encode(normalized);
	};
}
