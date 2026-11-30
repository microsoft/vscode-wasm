import { cli as cliShim, clocks, filesystem as filesystemShim, http, random, sockets } from '@bytecodealliance/preview3-shim';
import { cli as cliCompatShim, io as ioCompatShim, random as randomCompatShim } from '@bytecodealliance/preview2-shim';
import type { BrowserCliConfig } from '@bytecodealliance/preview2-shim/cli';
import type { OutputStreamHandler } from '@bytecodealliance/preview2-shim/io';
import type { BrowserFilesystemConfig } from '@bytecodealliance/preview3-shim/filesystem';

export { AsyncDirectoryFilesystemAdapter, InMemoryDirectoryHandle, loadAsyncDirectoryCapability, writeAsyncDirectoryTree } from './asyncDirectoryFilesystem.js';
export type { AsyncDirectoryCapability, AsyncDirectoryEntry, AsyncDirectoryHandle } from './asyncDirectoryFilesystem.js';

export { DeviceDriverFilesystemAdapter, loadDeviceDriverCapability } from './deviceDriverFilesystemAdapter.js';
export type { DeviceDriverCapability, DriverLike } from './deviceDriverFilesystemAdapter.js';

export type CoreModuleLoader = (path: string) => WebAssembly.Module | Promise<WebAssembly.Module>;
export type Preview3CliConfig = Omit<BrowserCliConfig, 'stdin' | 'stdout' | 'stderr'> & {
	stdin: { blockingRead(len: bigint): Uint8Array | Promise<Uint8Array> };
	stdout: OutputStreamHandler;
	stderr: OutputStreamHandler;
};

export interface Preview3CommandExports {
	run: {
		run(): Promise<void>;
	};
}

export interface Preview3ComponentFactory<TImports extends object> {
	instantiate(
		getCoreModule: CoreModuleLoader,
		imports: TImports
	): Preview3CommandExports | Promise<Preview3CommandExports>;
}

export interface Preview3ImportScope<TImports extends object> {
	imports: TImports;
	dispose(): void | Promise<void>;
}

export interface Preview3ImportScopeOptions<TCapability> {
	cli: Preview3CliConfig;
	filesystem: BrowserFilesystemConfig<TCapability>;
}

export function createWasiPreview3ImportScope<TCapability>(
	options: Preview3ImportScopeOptions<TCapability>
) {
	cliShim._setArgs(options.cli.arguments ?? []);
	cliShim._setEnv(options.cli.environment ?? {});
	cliShim._setCwd(options.cli.initialCwd ?? '/');
	// preview3-shim's own types declare a synchronous blockingRead. Its real
	// caller (`readableFromPreview2Input`'s `pull()`) awaits it, so a
	// Promise-returning handler also works at runtime. That lets a host
	// bridge to a real async source directly, with no `Atomics.wait`
	// thread-blocking needed to satisfy the declared sync contract.
	cliShim._setStdin(options.cli.stdin as unknown as NonNullable<BrowserCliConfig['stdin']>);
	cliShim._setStdout(options.cli.stdout);
	cliShim._setStderr(options.cli.stderr);
	const fs = filesystemShim.createFilesystem(options.filesystem);
	// Some wasip3 toolchains (e.g. getrandom, and wasi-libc's stderr path)
	// still lower to wasi 0.2 interfaces rather than their 0.3 equivalents.
	// Within one core module, both versions collapse to the same unversioned
	// import name. The merged object below must expose both shapes.
	// cliShim's stderr setters above already target the preview2-shim
	// singletons cliCompatShim reads from.
	const stderr = { ...cliShim.stderr, ...cliCompatShim.stderr };
	const randomRandom = { ...random.random, ...randomCompatShim.random };
	const imports = {
		'wasi:cli/environment': cliShim.environment,
		'wasi:cli/exit': cliShim.exit,
		'wasi:cli/stderr': stderr,
		'wasi:cli/stdin': cliShim.stdin,
		'wasi:cli/stdout': cliShim.stdout,
		'wasi:cli/terminal-input': cliShim.terminalInput,
		'wasi:cli/terminal-output': cliShim.terminalOutput,
		'wasi:cli/terminal-stderr': cliShim.terminalStderr,
		'wasi:cli/terminal-stdin': cliShim.terminalStdin,
		'wasi:cli/terminal-stdout': cliShim.terminalStdout,
		'wasi:cli/types': {},
		'wasi:clocks/monotonic-clock': clocks.monotonicClock,
		'wasi:clocks/system-clock': clocks.systemClock,
		'wasi:clocks/types': clocks.types,
		'wasi:filesystem/preopens': fs.preopens,
		'wasi:filesystem/types': fs.types,
		'wasi:http/client': http.client,
		'wasi:http/handler': http.handler,
		'wasi:http/types': http.types,
		'wasi:io/error': ioCompatShim.error,
		'wasi:io/streams': ioCompatShim.streams,
		'wasi:random/insecure-seed': random.insecureSeed,
		'wasi:random/insecure': random.insecure,
		'wasi:random/random': randomRandom,
		'wasi:sockets/ip-name-lookup': sockets.ipNameLookup,
		'wasi:sockets/types': sockets.types,
	};
	// JCO types retain interface versions, while generated runtime lookups omit them.
	const versionedImports = Object.assign(imports, {
		'wasi:cli/environment@0.3.0': imports['wasi:cli/environment'],
		'wasi:cli/exit@0.3.0': imports['wasi:cli/exit'],
		'wasi:cli/stderr@0.3.0': cliShim.stderr,
		'wasi:cli/stderr@0.2.12': cliCompatShim.stderr,
		'wasi:cli/stdin@0.3.0': imports['wasi:cli/stdin'],
		'wasi:cli/stdout@0.3.0': imports['wasi:cli/stdout'],
		'wasi:cli/terminal-input@0.3.0': imports['wasi:cli/terminal-input'],
		'wasi:cli/terminal-output@0.3.0': imports['wasi:cli/terminal-output'],
		'wasi:cli/terminal-stderr@0.3.0': imports['wasi:cli/terminal-stderr'],
		'wasi:cli/terminal-stdin@0.3.0': imports['wasi:cli/terminal-stdin'],
		'wasi:cli/terminal-stdout@0.3.0': imports['wasi:cli/terminal-stdout'],
		'wasi:cli/types@0.3.0': imports['wasi:cli/types'],
		'wasi:clocks/monotonic-clock@0.3.0': imports['wasi:clocks/monotonic-clock'],
		'wasi:clocks/system-clock@0.3.0': imports['wasi:clocks/system-clock'],
		'wasi:clocks/types@0.3.0': imports['wasi:clocks/types'],
		'wasi:filesystem/preopens@0.3.0': imports['wasi:filesystem/preopens'],
		'wasi:filesystem/types@0.3.0': imports['wasi:filesystem/types'],
		'wasi:http/client@0.3.0': imports['wasi:http/client'],
		'wasi:http/handler@0.3.0': imports['wasi:http/handler'],
		'wasi:http/types@0.3.0': imports['wasi:http/types'],
		'wasi:io/error@0.2.12': ioCompatShim.error,
		'wasi:io/streams@0.2.12': ioCompatShim.streams,
		'wasi:random/insecure-seed@0.3.0': imports['wasi:random/insecure-seed'],
		'wasi:random/insecure@0.3.0': imports['wasi:random/insecure'],
		'wasi:random/random@0.3.0': random.random,
		'wasi:random/random@0.2.12': randomCompatShim.random,
		'wasi:sockets/ip-name-lookup@0.3.0': imports['wasi:sockets/ip-name-lookup'],
		'wasi:sockets/types@0.3.0': imports['wasi:sockets/types'],
	});

	return {
		imports: versionedImports,
		// Drain any stdout/stderr writes the component started but didn't await;
		// without this, bytes written just before exit can be lost.
		dispose: async () => {
			try {
				await cliShim._shutdown();
			} finally {
				await fs.dispose();
			}
		}
	};
}

export interface Preview3RunOptions {
	/**
	 * Cancels the command. A queued command never starts. A running command is
	 * given `ABORT_GRACE_MS` to finish, for example after its stdin ends, before
	 * the call rejects and the next queued command starts.
	 */
	signal?: AbortSignal;
}

const ABORT_GRACE_MS = 2000;

// The Preview 3 shim's CLI imports are shared singletons, so processes must not overlap.
let queuedProcess: Promise<void> = Promise.resolve();

export async function runPreview3Command<TImports extends object>(
	factory: Preview3ComponentFactory<TImports>,
	getCoreModule: CoreModuleLoader,
	createImports: () => Preview3ImportScope<TImports> | Promise<Preview3ImportScope<TImports>>,
	options?: Preview3RunOptions
): Promise<number> {
	const signal = options?.signal;
	const previous = queuedProcess;
	let release!: () => void;
	queuedProcess = new Promise<void>(resolve => { release = resolve; });
	try {
		await abortable(previous.then(() => 0), signal, 0);
		return await runPreview3CommandQueued(factory, getCoreModule, createImports, signal);
	} finally {
		// The next command must not start before the previous one has finished,
		// even when this one was cancelled while still waiting.
		void previous.then(release, release);
	}
}

function abortable<T>(promise: Promise<T>, signal: AbortSignal | undefined, graceMs: number): Promise<T> {
	if (signal === undefined) {
		return promise;
	}
	return new Promise<T>((resolve, reject) => {
		let timer: ReturnType<typeof setTimeout> | undefined;
		const onAbort = () => {
			timer = setTimeout(() => reject(signal.reason ?? new Error('Aborted')), graceMs);
		};
		promise.then(resolve, reject).finally(() => {
			clearTimeout(timer);
			signal.removeEventListener('abort', onAbort);
		});
		if (signal.aborted) {
			onAbort();
		} else {
			signal.addEventListener('abort', onAbort, { once: true });
		}
	});
}

type Outcome = { ok: true; code: number } | { ok: false; error: unknown };

async function runPreview3CommandQueued<TImports extends object>(
	factory: Preview3ComponentFactory<TImports>,
	getCoreModule: CoreModuleLoader,
	createImports: () => Preview3ImportScope<TImports> | Promise<Preview3ImportScope<TImports>>,
	signal: AbortSignal | undefined
): Promise<number> {
	signal?.throwIfAborted();
	const scope = await createImports();
	let outcome: Outcome;
	try {
		const component = await factory.instantiate(getCoreModule, scope.imports);
		const run = component.run.run().then(() => 0, (error: unknown) => {
			if (isComponentExit(error)) {
				return error.code;
			}
			throw error;
		});
		outcome = { ok: true, code: await abortable(run, signal, ABORT_GRACE_MS) };
	} catch (error) {
		outcome = { ok: false, error };
	}
	try {
		await scope.dispose();
	} catch (error) {
		// A failed flush means data may be lost. Report it unless the run already failed.
		if (outcome.ok) {
			outcome = { ok: false, error };
		}
	}
	if (!outcome.ok) {
		throw outcome.error;
	}
	return outcome.code;
}

function isComponentExit(error: unknown): error is Error & { exitError: true; code: number } {
	return error instanceof Error
		&& 'exitError' in error
		&& error.exitError === true
		&& 'code' in error
		&& typeof error.code === 'number';
}
