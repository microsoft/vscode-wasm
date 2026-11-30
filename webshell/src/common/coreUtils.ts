/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
import { ExtensionContext, Uri, workspace } from 'vscode';

import type { Stdio, WasmPseudoterminal } from '@vscode/wasm-wasi/v1';
import { Wasm2, type IWasm2 } from '@vscode/wasm-wasi/v2';
import type { CoreModuleLoader, Preview3ComponentFactory } from '@vscode/wasm-wasi/v2';

import RAL from './ral';
import { writeTo } from './stdio';
import { HandlerTarget } from './types';

const WORKSPACE_MOUNT_POINT = '/workspace';
const WORKSPACES_MOUNT_POINT = '/workspaces';
const EXIT_CODE_INTERRUPTED = 130;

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
 * `@vscode/wasm-wasi/v2`'s Preview 3 surface.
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
 * Known limitation: `readline()` resolving with `''` is ambiguous between "stdin is
 * closed" and "an empty line that was already buffered". Both are treated as end of input.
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
			const loaded: Promise<Preview3ComponentFactory<Record<string, unknown>>> = import(`${uri.toString()}`);
			// A failed import must not stay cached.
			loaded.catch(() => { this.coreUtils = undefined; });
			this.coreUtils = loaded;
		}
		return this.coreUtils;
	}

	private getCoreModuleLoader(): CoreModuleLoader {
		const extensionUri = this.context.extensionUri;
		return (name: string) => RAL().webAssembly.compile(Uri.joinPath(extensionUri, 'wasm', 'coreutils-preview3', name));
	}

	private async execute(command: string, args: string[], cwd: string, needsFilesystem: boolean, addCwd: boolean, stdio: Stdio): Promise<number> {
		const wasm2 = await Wasm2.load();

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

		const preopens: Record<string, unknown> = {};
		if (needsFilesystem) {
			const folders = workspace.workspaceFolders ?? [];
			for (const folder of folders) {
				const mountPoint = folders.length === 1 ? WORKSPACE_MOUNT_POINT : `${WORKSPACES_MOUNT_POINT}/${folder.name}`;
				preopens[mountPoint] = await wasm2.preview3.loadDirectoryCapability(wasm2.createVSCodeDirectoryHandle(folder.uri));
			}
		}
		const stdioIn = stdio.in;
		const terminal = STDIN_CAPABLE.has(command) && !fileFound && stdioIn?.kind === 'terminal' ? stdioIn.terminal : undefined;

		const component = await this.getCoreUtils();
		const abort = new AbortController();
		const ctrlC = terminalOf(stdio)?.onDidCtrlC(() => abort.abort());
		try {
			return await this.run(wasm2, component, newArgs, preopens, stdio, terminal, abort);
		} catch (error) {
			if (abort.signal.aborted) {
				return EXIT_CODE_INTERRUPTED;
			}
			throw error;
		} finally {
			ctrlC?.dispose();
		}
	}

	private run(wasm2: IWasm2, component: Preview3ComponentFactory<Record<string, unknown>>, newArgs: string[], preopens: Record<string, unknown>, stdio: Stdio, terminal: WasmPseudoterminal | undefined, abort: AbortController): Promise<number> {
		return wasm2.preview3.runCommand(
			component,
			this.getCoreModuleLoader(),
			async () => wasm2.preview3.createImportScope({
				cli: {
					arguments: newArgs,
					environment: {},
					// Deliberately not the shell's cwd. When a component's initial
					// cwd exactly equals a preopen's mount name, path resolution
					// breaks even for absolute paths under it. We already resolve
					// relative arguments to absolute ones above, so the guest
					// never needs its own cwd for that.
					initialCwd: '/',
					stdin: { blockingRead: terminal !== undefined ? readlineFrom(terminal, abort.signal) : () => new Uint8Array() },
					stdout: { write: writeTo(stdio, 'out') },
					stderr: { write: writeTo(stdio, 'err') }
				},
				filesystem: {
					adapter: await wasm2.preview3.createFilesystemAdapter(),
					preopens
				}
			}),
			{ signal: abort.signal }
		);
	}
}

function terminalOf(stdio: Stdio): WasmPseudoterminal | undefined {
	for (const descriptor of [stdio.in, stdio.out, stdio.err]) {
		if (descriptor?.kind === 'terminal') {
			return descriptor.terminal;
		}
	}
	return undefined;
}

// `readline()` throws when a read is already pending, so a read that lost a race
// must be reused by the next caller instead of being started again.
const pendingLines = new WeakMap<WasmPseudoterminal, Promise<string>>();

function nextLine(terminal: WasmPseudoterminal): Promise<string> {
	let pending = pendingLines.get(terminal);
	if (pending === undefined) {
		pending = terminal.readline().finally(() => pendingLines.delete(terminal));
		pendingLines.set(terminal, pending);
	}
	return pending;
}

/** A `blockingRead` that reads one line at a time from a real terminal and ends when `signal` aborts. */
function readlineFrom(terminal: WasmPseudoterminal, signal: AbortSignal): () => Promise<Uint8Array> {
	return async () => {
		let onAbort: (() => void) | undefined;
		const aborted = new Promise<null>(resolve => {
			onAbort = () => resolve(null);
			if (signal.aborted) {
				resolve(null);
			} else {
				signal.addEventListener('abort', onAbort, { once: true });
			}
		});
		let line: string | null;
		try {
			line = await Promise.race([nextLine(terminal), aborted]);
		} finally {
			signal.removeEventListener('abort', onAbort!);
		}
		if (line === null || line === '') {
			throw { tag: 'closed' };
		}
		// WasmPseudoterminalImpl.readline() includes the trailing newline only when the
		// read was pending as Enter was pressed. Add it when it is missing.
		const normalized = line.endsWith('\n') ? line : `${line}\n`;
		return new TextEncoder().encode(normalized);
	};
}
