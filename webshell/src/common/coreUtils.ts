/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
import { ExtensionContext, Uri, workspace } from 'vscode';

import type { Stdio } from '@vscode/wasm-wasi/v1';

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

/**
 * Runs the Webshell's coreutils as a wasip3 component through
 * `@vscode/wasm-wasi-core-preview3`.
 *
 * Stdin is not supported yet. `WasmPseudoterminal` only exposes an async
 * `read`, but this package's Preview 3 runtime needs a synchronous
 * `blockingRead`. It mirrors a whole workspace subtree into memory up
 * front instead (see `AsyncDirectoryFilesystemAdapter`), rather than
 * bridging each guest read to an async host call. Commands that fall
 * back to reading stdin when given no file argument (e.g. `cat`, `wc`)
 * see immediate EOF instead of blocking on terminal input.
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
		if (needsFilesystem) {
			const path = RAL().path;
			let fileFound = false;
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

		const write = (sink: 'out' | 'err') => (buffer: Uint8Array): void => {
			const descriptor = stdio[sink];
			if (descriptor === undefined || descriptor.kind !== 'terminal') {
				return;
			}
			void descriptor.terminal.write(buffer);
		};

		const preopens: Record<string, AsyncDirectoryCapability> = {};
		if (needsFilesystem) {
			const workspaceFolder = workspace.workspaceFolders?.[0];
			if (workspaceFolder !== undefined) {
				preopens[WORKSPACE_MOUNT_POINT] = await loadAsyncDirectoryCapability(new VscodeDirectoryHandle(workspaceFolder.uri));
			}
		}

		const component = await this.getCoreUtils();
		return runPreview3Command(
			component,
			this.getCoreModuleLoader(),
			() => createWasiPreview3ImportScope({
				cli: {
					arguments: newArgs,
					environment: {},
					// Deliberately not `cwd`: when a component's initial cwd
					// exactly equals a preopen's mount name, path resolution
					// breaks even for absolute paths under it. We already
					// resolve relative arguments to absolute ones above, so
					// the guest never needs its own cwd for that.
					initialCwd: '/',
					// No stdin support yet - see the class comment.
					stdin: { blockingRead: () => new Uint8Array() },
					stdout: { write: write('out') },
					stderr: { write: write('err') }
				},
				filesystem: {
					adapter: new AsyncDirectoryFilesystemAdapter(),
					preopens
				}
			})
		);
	}
}
