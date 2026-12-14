import { cli as cliShim, clocks, filesystem as filesystemShim, http, io, random, sockets } from '@bytecodealliance/preview2-shim';
import type { BrowserCliConfig } from '@bytecodealliance/preview2-shim/cli';
import type { OutputStreamHandler } from '@bytecodealliance/preview2-shim/io';
import type { BrowserFilesystemConfig } from '@bytecodealliance/preview2-shim/filesystem';

// Duplicated rather than imported from '../preview3/index.js': that file
// re-exports this module, so importing back from it would make the two
// projects' TS project references circular.
export type CoreModuleLoader = (path: string) => WebAssembly.Module | Promise<WebAssembly.Module>;

export type Preview2CliConfig = Omit<BrowserCliConfig, 'stdin' | 'stdout' | 'stderr'> & {
	// Synchronous only: `--instantiation async` lets the host build imports itself, but it
	// does not enable import suspension, so generated wasi:cli/stdin calls still expect
	// bytes back immediately, not a Promise.
	stdin: { blockingRead(len: bigint): Uint8Array };
	stdout: OutputStreamHandler;
	stderr: OutputStreamHandler;
};

/**
 * A wasip2 component's `instantiate`, as produced by `jco transpile
 * --instantiation async` - the host builds and injects `imports` itself,
 * rather than the component self-importing a shim's global singletons.
 */
export interface Preview2ComponentFactory<TImports extends object, TExports> {
	instantiate(
		getCoreModule: CoreModuleLoader,
		imports: TImports
	): TExports | Promise<TExports>;
}

export interface Preview2ImportScope<TImports extends object> {
	imports: TImports;
	dispose(): void | Promise<void>;
}

export interface Preview2ImportScopeOptions<TCapability> {
	cli: Preview2CliConfig;
	filesystem: BrowserFilesystemConfig<TCapability>;
}

/**
 * Builds a wasip2 (Preview 2) import scope for one component invocation.
 *
 * Unlike the Preview 3 shim, `@bytecodealliance/preview2-shim`'s `createCli`
 * and `createFilesystem` both return isolated namespaces rather than
 * mutating process-wide singletons, so concurrent wasip2 invocations - and
 * wasip2 running alongside wasip3 - don't need to be serialized against
 * each other.
 */
export function createWasiPreview2ImportScope<TCapability>(
	options: Preview2ImportScopeOptions<TCapability>
) {
	const cli = cliShim.createCli(options.cli as unknown as BrowserCliConfig);
	const fs = filesystemShim.createFilesystem(options.filesystem);
	const imports = {
		'wasi:cli/environment': cli.environment,
		'wasi:cli/exit': cli.exit,
		'wasi:cli/stderr': cli.stderr,
		'wasi:cli/stdin': cli.stdin,
		'wasi:cli/stdout': cli.stdout,
		'wasi:cli/terminal-input': cli.terminalInput,
		'wasi:cli/terminal-output': cli.terminalOutput,
		'wasi:cli/terminal-stderr': cli.terminalStderr,
		'wasi:cli/terminal-stdin': cli.terminalStdin,
		'wasi:cli/terminal-stdout': cli.terminalStdout,
		'wasi:clocks/monotonic-clock': clocks.monotonicClock,
		'wasi:clocks/wall-clock': clocks.wallClock,
		'wasi:filesystem/preopens': fs.preopens,
		'wasi:filesystem/types': fs.types,
		'wasi:http/incoming-handler': http.incomingHandler,
		'wasi:http/outgoing-handler': http.outgoingHandler,
		'wasi:http/types': http.types,
		'wasi:io/error': io.error,
		'wasi:io/poll': io.poll,
		'wasi:io/streams': io.streams,
		'wasi:random/insecure': random.insecure,
		'wasi:random/insecure-seed': random.insecureSeed,
		'wasi:random/random': random.random,
		'wasi:sockets/instance-network': sockets.instanceNetwork,
		'wasi:sockets/ip-name-lookup': sockets.ipNameLookup,
		'wasi:sockets/network': sockets.network,
		'wasi:sockets/tcp': sockets.tcp,
		'wasi:sockets/tcp-create-socket': sockets.tcpCreateSocket,
		'wasi:sockets/udp': sockets.udp,
		'wasi:sockets/udp-create-socket': sockets.udpCreateSocket
	};

	return {
		imports,
		dispose: async () => {
			await fs.dispose();
		}
	};
}

/**
 * Instantiates a wasip2 component and invokes `use` with its exports; no
 * calling convention (e.g. a `run` export) is assumed, since wasip2
 * components aren't necessarily `wasi:cli/run` worlds.
 *
 * The import scope stays alive for the duration of `use`, since exports
 * (e.g. a CLI subcommand function) are typically called after
 * `instantiate` returns, not during it - disposing right after
 * `instantiate` would tear down the filesystem/stdio the export call
 * still needs.
 */
export async function runPreview2Component<TImports extends object, TExports, TResult>(
	factory: Preview2ComponentFactory<TImports, TExports>,
	getCoreModule: CoreModuleLoader,
	createImports: () => Preview2ImportScope<TImports> | Promise<Preview2ImportScope<TImports>>,
	use: (exports: TExports) => TResult | Promise<TResult>
): Promise<TResult> {
	const scope = await createImports();
	try {
		const exports = await factory.instantiate(getCoreModule, scope.imports);
		return await use(exports);
	} finally {
		await scope.dispose();
	}
}
