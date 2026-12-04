/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
import type { SemVer } from 'semver';
import { Extension, extensions as Extensions } from 'vscode';

import semverParse = require('semver/functions/parse');
import semverSatisfies = require('semver/functions/satisfies');

import type { RootFileSystem, Wasm } from './v1';

export type { Wasm } from './v1';

/**
 * Structural duplicates of the corresponding types in
 * `wasm-wasi-core/src/common/preview3Types.ts`. `wasm-wasi-core` isn't an
 * importable npm package (it's a VS Code extension reached only through
 * `Wasm2.load()`'s activation lookup below), so these shapes are
 * redeclared here, the same way `Wasm` itself is redeclared in `./v1`
 * rather than imported from the extension.
 */
export type CoreModuleLoader = (path: string) => WebAssembly.Module | Promise<WebAssembly.Module>;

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

export interface Preview2ComponentFactory<TImports extends object, TExports> {
	instantiate(
		getCoreModule: CoreModuleLoader,
		imports: TImports
	): TExports | Promise<TExports>;
}

export interface Preview3RunOptions {
	signal?: {
		readonly aborted: boolean;
		readonly reason?: unknown;
		addEventListener(type: 'abort', listener: () => void, options?: { once?: boolean }): void;
		removeEventListener(type: 'abort', listener: () => void): void;
	};
}
export interface AsyncDirectoryEntry {
	name: string;
	isDirectory: boolean;
}

export interface AsyncDirectoryHandle {
	list(): Promise<AsyncDirectoryEntry[]>;
	getDirectory(name: string): AsyncDirectoryHandle;
	readFile(name: string): Promise<Uint8Array>;
	writeFile(name: string, content: Uint8Array): Promise<void>;
	getOrCreateDirectory(name: string): Promise<AsyncDirectoryHandle>;
	remove(name: string, options: { recursive: boolean }): Promise<void>;
}

export interface OpaqueImportScope {
	imports: Record<string, unknown>;
	dispose(): void | Promise<void>;
}

export interface Preview3Namespace {
	createImportScope(options: unknown): Promise<OpaqueImportScope>;
	runCommand(
		factory: Preview3ComponentFactory<Record<string, unknown>>,
		getCoreModule: CoreModuleLoader,
		createImports: () => OpaqueImportScope | Promise<OpaqueImportScope>,
		options?: Preview3RunOptions
	): Promise<number>;
	createPreview2ImportScope(options: unknown): Promise<OpaqueImportScope>;
	runPreview2Component<TExports, TResult>(
		factory: Preview2ComponentFactory<Record<string, unknown>, TExports>,
		getCoreModule: CoreModuleLoader,
		createImports: () => OpaqueImportScope | Promise<OpaqueImportScope>,
		use: (exports: TExports) => TResult | Promise<TResult>
	): Promise<TResult>;

	/** An `adapter` for a Preview 2/3 import scope's `filesystem` option, backed by `AsyncDirectoryHandle` preopens. */
	createFilesystemAdapter(): Promise<unknown>;
	/** A `preopens` entry for a Preview 2/3 import scope's `filesystem` option. */
	loadDirectoryCapability(handle: AsyncDirectoryHandle): Promise<unknown>;
	/** A purely in-memory `AsyncDirectoryHandle`, for mounts that don't need to persist past one invocation. */
	createInMemoryDirectoryHandle(): Promise<AsyncDirectoryHandle>;

	/**
	 * A `{ adapter, capability }` pair for a Preview 2/3 import scope's
	 * `filesystem` option, backed by the same `FileSystemDeviceDriver`
	 * instance a wasip1 mount of `uri` would use - so a wasip1 process and a
	 * Preview 3 component can share one live filesystem backend.
	 */
	createDeviceDriverFilesystemAdapter(uri: import('vscode').Uri): Promise<{ adapter: unknown; capability: unknown }>;

	/**
	 * A `{ adapter, capability }` pair like `createDeviceDriverFilesystemAdapter`, but backed by
	 * the `FileSystemDeviceDriver` behind an already-created `RootFileSystem` rather than one
	 * looked up by `Uri`, so a command can share a wasip1 root's live mounts.
	 */
	createDeviceDriverFilesystemAdapterForRootFileSystem(rootFileSystem: RootFileSystem): Promise<{ adapter: unknown; capability: unknown }>;
}

/**
 * Extends `Wasm` with Preview 3 / Preview 2 component execution. Returned
 * only by `Wasm2.load()`; `Wasm.load()` (from `./v1`) keeps returning a
 * plain `Wasm` with unchanged behavior.
 */
export interface IWasm2 extends Omit<Wasm, 'versions'> {
	// `Wasm`'s own `versions` field is misspelled (`apt` instead of `api`); the actual runtime
	// value has always had `api`, so redeclaring it here - rather than inheriting the typo'd
	// shape - lets `Wasm2.api().versions.api` type-check without a cast.
	readonly versions: { api: number; extension: string };
	readonly preview3: Preview3Namespace;
	createVSCodeDirectoryHandle(uri: import('vscode').Uri): AsyncDirectoryHandle;
}

interface APILoader {
	load(apiVersion: 2): IWasm2;
}

export namespace Wasm2 {
	let $api: IWasm2 | undefined | null = undefined;
	let $promise: Promise<IWasm2> | undefined | null = undefined;

	export function api(): IWasm2 {
		if ($api === null) {
			throw new Error(`Unable to activate WASM WASI Core extension`);
		}
		if ($api === undefined) {
			throw new Error(`Wasm2 API not yet loaded. Call await Wasm2.load() first.`);
		}
		return $api;
	}

	export async function load(): Promise<IWasm2> {
		if ($promise === null) {
			throw new Error(`Unable to activate WASM WASI Core extension`);
		}
		if ($promise !== undefined) {
			return $promise;
		}
		const wasiCoreExt = Extensions.getExtension<APILoader>('ms-vscode.wasm-wasi-core');
		if (wasiCoreExt === undefined) {
			throw new Error(`Unable to load WASM WASI Core extension.`);
		}
		$promise = doLoad(wasiCoreExt);
		return $promise;
	}

	async function doLoad(wasiCoreExt: Extension<APILoader>): Promise<IWasm2> {
		try {
			const loader = await wasiCoreExt.activate();
			const api = loader.load(2);
			if ((api.versions as unknown as { api?: number }).api === undefined || (api.versions as unknown as { api: number }).api < 2 || api.preview3 === undefined) {
				throw new Error(`WASM WASI Core extension version ${api.versions.extension} does not provide API version 2`);
			}
			const extVersion: SemVer | null = semverParse(api.versions.extension);
			if (extVersion === null) {
				throw new Error(`Unable to parse WASM WASI Core extension version: ${api.versions.extension}`);
			}
			// The Preview 2/3 surface (API version 2) ships starting with extension 1.0.4.
			if (!semverSatisfies(extVersion, '^1.0.4')) {
				throw new Error(`WASM WASI Core extension version ${api.versions.extension} is not compatible with this API version 2`);
			}
			$api = api;
			return $api;
		} catch (error) {
			$api = null;
			throw error;
		}
	}
}
