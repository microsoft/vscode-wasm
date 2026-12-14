/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
import { ExtensionContext, Uri, workspace } from 'vscode';

import type { RootFileSystem, Stdio, WasmPseudoterminal } from '@vscode/wasm-wasi/v1';
import { Wasm2, type IWasm2 } from '@vscode/wasm-wasi/v2';
import type { CoreModuleLoader, Preview3ComponentFactory } from '@vscode/wasm-wasi/v2';

import RAL from './ral';
import { nextLine, writeTo } from './stdio';
import { HandlerTarget } from './types';
import { WebShell } from './webShell';

const EXIT_CODE_INTERRUPTED = 130;

/**
 * Commands dispatched through the busybox-style wasip3 coreutils component,
 * whether each needs the workspace filesystem mounted, and whether it can
 * change that filesystem's structure (as opposed to just file content).
 *
 * `ls`/`dir`/`vdir` also get `cwd` appended when called with no path
 * argument.
 */
const COMMANDS: Record<string, { filesystem: boolean; addCwd: boolean; mutatesFilesystem: boolean }> = {
	basenc: { filesystem: true, addCwd: false, mutatesFilesystem: false },
	cat: { filesystem: true, addCwd: false, mutatesFilesystem: false },
	comm: { filesystem: true, addCwd: false, mutatesFilesystem: false },
	cp: { filesystem: true, addCwd: false, mutatesFilesystem: true },
	date: { filesystem: false, addCwd: false, mutatesFilesystem: false },
	dir: { filesystem: true, addCwd: true, mutatesFilesystem: false },
	echo: { filesystem: false, addCwd: false, mutatesFilesystem: false },
	expand: { filesystem: true, addCwd: false, mutatesFilesystem: false },
	factor: { filesystem: false, addCwd: false, mutatesFilesystem: false },
	head: { filesystem: true, addCwd: false, mutatesFilesystem: false },
	ls: { filesystem: true, addCwd: true, mutatesFilesystem: false },
	mkdir: { filesystem: true, addCwd: false, mutatesFilesystem: true },
	mv: { filesystem: true, addCwd: false, mutatesFilesystem: true },
	printenv: { filesystem: false, addCwd: false, mutatesFilesystem: false },
	realpath: { filesystem: true, addCwd: false, mutatesFilesystem: false },
	rm: { filesystem: true, addCwd: false, mutatesFilesystem: true },
	rmdir: { filesystem: true, addCwd: false, mutatesFilesystem: true },
	sleep: { filesystem: false, addCwd: false, mutatesFilesystem: false },
	tail: { filesystem: true, addCwd: false, mutatesFilesystem: false },
	touch: { filesystem: true, addCwd: false, mutatesFilesystem: true },
	unexpand: { filesystem: true, addCwd: false, mutatesFilesystem: false },
	unlink: { filesystem: true, addCwd: false, mutatesFilesystem: true },
	vdir: { filesystem: true, addCwd: true, mutatesFilesystem: false },
	wc: { filesystem: true, addCwd: false, mutatesFilesystem: false }
};

/**
 * Runs the Webshell's coreutils as a wasip3 component.
 *
 * Stdin reads are asynchronous, so a pending read never blocks stdout delivery.
 */
export class CoreUtils {

	private readonly context: ExtensionContext;
	private coreUtils: Promise<Preview3ComponentFactory<Record<string, unknown>>> | undefined;
	// Reused across commands that only read the filesystem: `loadDeviceDriverCapability`
	// walks the whole mounted tree up front, so rebuilding it for every `cat`/`ls` makes
	// even a single small file cost O(entire workspace). Dropped whenever a coreutils command
	// might have changed the structure it describes (see `mutatesFilesystem`), whenever a raw
	// filesystem watcher observes *any* change under a workspace folder - a VS Code editor
	// save, another extension, a Preview 1 process, a direct `workspace.fs` call, all the same
	// as an external one, none of which fire the higher-level `workspace.onDid*Files` events -
	// or after a failed dispose, so the next command rebuilds a fresh one instead of reusing a
	// stale or possibly-corrupted one. The capability also caches file sizes and modification
	// times, so content-only changes (`onDidChange`) must invalidate it too, not just
	// create/delete/rename.
	private filesystemBridge: { rootFileSystem: RootFileSystem; adapter: unknown; capability: unknown } | undefined;
	// Bumped by every invalidation, so `getFilesystemBridge` can tell whether one happened
	// while it was still building a bridge (see there).
	private filesystemGeneration = 0;

	constructor(context: ExtensionContext) {
		this.context = context;
		const watcher = workspace.createFileSystemWatcher('**/*');
		context.subscriptions.push(
			watcher,
			watcher.onDidCreate(() => this.invalidateFilesystemBridge()),
			watcher.onDidDelete(() => this.invalidateFilesystemBridge()),
			watcher.onDidChange(() => this.invalidateFilesystemBridge()),
			// The workspace filesystem watcher above never fires for this: registering or
			// unregistering a command mutates the `/usr/bin` memory mount directly, not through
			// `workspace.fs`.
			WebShell.onDidChangeCommands(() => this.invalidateFilesystemBridge())
		);
	}

	private invalidateFilesystemBridge(): void {
		this.filesystemBridge = undefined;
		this.filesystemGeneration++;
	}

	public contributeHandlers(target: HandlerTarget): void {
		for (const [name, { filesystem, addCwd, mutatesFilesystem }] of Object.entries(COMMANDS)) {
			target.registerCommandHandler(name, async (command, args, cwd, stdio, rootFileSystem) => {
				return this.execute(command, args, cwd, filesystem, addCwd, mutatesFilesystem, stdio, rootFileSystem);
			});
		}
	}

	private async getFilesystemBridge(wasm2: IWasm2, rootFileSystem: RootFileSystem): Promise<{ adapter: unknown; capability: unknown }> {
		if (this.filesystemBridge?.rootFileSystem === rootFileSystem) {
			return this.filesystemBridge;
		}
		// Captured before the (possibly long) walk below: an invalidation arriving while it's
		// in flight must still take effect, even though the walk started before - and did not
		// see - whatever change triggered it. Caching the result anyway would otherwise un-do
		// the invalidation this build raced with, hiding it from every later command.
		const generation = this.filesystemGeneration;
		const bridge = await wasm2.preview3.createDeviceDriverFilesystemAdapterForRootFileSystem(rootFileSystem);
		if (this.filesystemGeneration === generation) {
			this.filesystemBridge = { rootFileSystem, ...bridge };
		}
		return bridge;
	}

	private async getCoreUtils(): Promise<Preview3ComponentFactory<Record<string, unknown>>> {
		if (this.coreUtils === undefined) {
			const uri = Uri.joinPath(this.context.extensionUri, 'wasm', 'coreutils-preview3', 'coreutils.js');
			// A template keeps tsc from requiring the generated, gitignored module (see bin/build-coreutils-preview3.sh).
			const loaded: Promise<Preview3ComponentFactory<Record<string, unknown>>> = import(`${uri.toString()}`);
			// A failed import must not stay cached.
			loaded.catch(() => { this.coreUtils = undefined; });
			this.coreUtils = loaded;
		}
		return this.coreUtils;
	}

	// Compiling a .wasm core module (unlike importing the generated JS wrapper cached in
	// `coreUtils`) is itself the expensive step; cached by name so repeated commands reuse the
	// same compiled module instead of recompiling the same binaries on every invocation. A
	// failed compile is dropped so the next command retries instead of failing forever.
	private readonly coreModules = new Map<string, Promise<WebAssembly.Module>>();

	private getCoreModuleLoader(): CoreModuleLoader {
		const extensionUri = this.context.extensionUri;
		return (name: string) => {
			let compiled = this.coreModules.get(name);
			if (compiled === undefined) {
				compiled = RAL().webAssembly.compile(Uri.joinPath(extensionUri, 'wasm', 'coreutils-preview3', name));
				compiled.catch(() => { this.coreModules.delete(name); });
				this.coreModules.set(name, compiled);
			}
			return compiled;
		};
	}

	private async execute(command: string, args: string[], cwd: string, needsFilesystem: boolean, addCwd: boolean, mutatesFilesystem: boolean, stdio: Stdio, rootFileSystem: RootFileSystem): Promise<number> {
		// Registered before the first await: `Wasm2.load()` and `getCoreUtils()` below can
		// each take a while on first use, and a Ctrl+C pressed during that startup window must
		// still cancel the command once it actually runs, not just clear the terminal's input.
		const abort = new AbortController();
		const ptyTerminal = terminalOf(stdio);
		const ctrlC = ptyTerminal?.onDidCtrlC(() => abort.abort());
		// Closing the terminal (e.g. the user closes the tab mid-`cat`) never fires Ctrl+C, so
		// without this the guest's stdin read is never released - it keeps holding the shared
		// Preview 3 queue (see `runPreview3Command`), blocking coreutils commands in every
		// other terminal indefinitely.
		const closed = ptyTerminal?.onDidCloseTerminal(() => abort.abort());
		try {
			const wasm2 = await Wasm2.load();

			let newArgs = args;
			let fileFound = false;
			let stdinOperandFound = false;
			if (needsFilesystem) {
				const path = RAL().path;
				newArgs = args.map(arg => {
					if (arg === '-') {
						stdinOperandFound = true;
						return arg;
					}
					if (arg.startsWith('-')) {
						return arg;
					}
					fileFound = true;
					return path.isAbsolute(arg) ? arg : path.join(cwd, arg);
				});
				if (!fileFound && !stdinOperandFound && addCwd) {
					newArgs = [...newArgs, cwd];
				}
			}
			newArgs = [command, ...newArgs];

			// Not predicted from the command name or operands: an interactive command outside
			// `STDIN_CAPABLE`'s old list, such as `cp -i`/`mv -i`/`rm -i` confirming an overwrite,
			// reads stdin too even though it always has a file operand. Any terminal supplied is
			// given to the component unconditionally - a command that never calls `blockingRead`
			// never consumes anything from it either way.
			const stdioIn = stdio.in;
			const terminal = stdioIn?.kind === 'terminal' ? stdioIn.terminal : undefined;

			const component = await this.getCoreUtils();
			// `runCommand` (via `run` below) rejects immediately if `abort.signal` is already
			// aborted, so a Ctrl+C during the startup awaits above still prevents the command
			// from ever instantiating, instead of letting it run uncancelled to completion.
			const exitCode = await this.run(wasm2, component, newArgs, needsFilesystem ? rootFileSystem : undefined, stdio, terminal, abort);
			// A command can finish cooperatively on its own after Ctrl+C (e.g. `readlineFrom`
			// reporting EOF lets `cat` return normally) without ever throwing, so a successful
			// result must still be treated as interrupted if the signal fired.
			return abort.signal.aborted ? EXIT_CODE_INTERRUPTED : exitCode;
		} catch (error) {
			// A failure might have left the cached bridge's capability (structure snapshot)
			// out of sync with the host, or the adapter in a partially disposed state.
			this.invalidateFilesystemBridge();
			if (abort.signal.aborted) {
				return EXIT_CODE_INTERRUPTED;
			}
			throw error;
		} finally {
			if (mutatesFilesystem) {
				// The cached capability's directory structure was snapshotted at load time;
				// a command that just changed it must not let the next command reuse it.
				this.invalidateFilesystemBridge();
			}
			ctrlC?.dispose();
			closed?.dispose();
		}
	}

	private run(wasm2: IWasm2, component: Preview3ComponentFactory<Record<string, unknown>>, newArgs: string[], rootFileSystem: RootFileSystem | undefined, stdio: Stdio, terminal: WasmPseudoterminal | undefined, abort: AbortController): Promise<number> {
		return wasm2.preview3.runCommand(
			component,
			this.getCoreModuleLoader(),
			async () => {
				// Bridged onto the shell's live `RootFileSystem` driver, so commands see the
				// same mounts (workspace folders, /usr/bin, extension contributions) `cd`
				// already sees, read on demand instead of snapshotting file content up front.
				// Cached across read-only commands; see `filesystemBridge`.
				const { adapter, capability } = rootFileSystem !== undefined
					? await this.getFilesystemBridge(wasm2, rootFileSystem)
					: { adapter: await wasm2.preview3.createFilesystemAdapter(), capability: undefined };
				return wasm2.preview3.createImportScope({
					cli: {
						arguments: newArgs,
						environment: {},
						// Not the shell's cwd: a cwd equal to a preopen's mount name breaks path resolution.
						// Relative arguments are already made absolute above.
						initialCwd: '/',
						stdin: { blockingRead: terminal !== undefined ? readlineFrom(terminal, abort.signal) : closedBlockingRead },
						stdout: { write: writeTo(stdio, 'out') },
						stderr: { write: writeTo(stdio, 'err') }
					},
					filesystem: {
						adapter,
						preopens: capability !== undefined ? { '/': capability } : {}
					}
				});
			},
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

/** When there is no terminal to read from, stdin is immediately at EOF. The shim only treats
 * a thrown `{ tag: 'closed' }` as EOF, not an empty buffer, so a reader (e.g. `factor` with no
 * arguments) would otherwise loop forever re-reading nothing. */
function closedBlockingRead(): never {
	throw { tag: 'closed' };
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
		// `WasmPseudoterminalImpl.readline()` already includes a line's own terminator, and
		// deliberately omits it for a partial line submitted via Ctrl+D with no Enter - adding
		// one here would turn that partial input into what looks like a complete line (e.g.
		// typing `abc` then Ctrl+D into `wc -l` must count zero lines, not one).
		return new TextEncoder().encode(line);
	};
}
