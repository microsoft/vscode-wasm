/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/**
 * Structural duplicates of the corresponding types in `./preview3/index.ts` /
 * `./preview3/preview2.ts` / `./preview3/asyncDirectoryFilesystem.ts`.
 *
 * `preview3/` is an ES module (it depends on `@bytecodealliance/*`, which is
 * ESM-only), while this file is part of the CommonJS `src/common` project.
 * A type-only import across that boundary pulls the ES module's source into
 * whatever CommonJS project consumes this file's declaration output (every
 * project that references `api.ts`), which then fails to type-check it under
 * its own, incompatible module resolution. Duplicating these small,
 * self-contained shapes here avoids that entirely; the real `preview3`
 * exports remain structurally compatible and are cast to these types at the
 * one call site in `api.ts` that bridges the two.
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

/**
 * An already-built Preview 2/3 import scope, as returned by
 * `Preview3Namespace.createImportScope` / `createPreview2ImportScope`.
 *
 * Kept opaque (`Record<string, unknown>` imports): the real options/imports
 * shapes (`Preview3ImportScopeOptions`, `BrowserFilesystemConfig`, ...) are
 * defined in terms of `@bytecodealliance/*`'s own ES module types, which
 * can't be named portably from this CommonJS file's declaration output.
 * Callers that need precise types import them directly from
 * `./preview3/index.js` / `./preview3/preview2.js`.
 */
export interface OpaqueImportScope {
	imports: Record<string, unknown>;
	dispose(): void | Promise<void>;
}

/** The subset of `AbortSignal` the Preview 3 runner uses. */
export interface AbortSignalLike {
	readonly aborted: boolean;
	readonly reason?: unknown;
	addEventListener(type: 'abort', listener: () => void, options?: { once?: boolean }): void;
	removeEventListener(type: 'abort', listener: () => void): void;
}

export interface Preview3RunOptions {
	signal?: AbortSignalLike;
}
