# WASM Component Model

[![Build Status](https://dev.azure.com/vscode/vscode-wasm/_apis/build/status/microsoft.vscode-wasm?branchName=main)](https://dev.azure.com/vscode/vscode-wasm/_build/latest?definitionId=47&branchName=main)

VS Code's implementation of the [WASM component model](https://github.com/WebAssembly/component-model/blob/main/design/mvp/Explainer.md). Besides the implementation of the [canonical ABI](https://github.com/WebAssembly/component-model/blob/main/design/mvp/CanonicalABI.md) the npm package also contains the wit2ts tool to generate TypeScript binding from a WIT file.

Example usages of the tool and the component model can be found here:

- [wasm-component-model](https://github.com/microsoft/vscode-extension-samples/tree/main/wasm-component-model): simple example using the component model to integrate a Rust function into a VS Code extension.
- [wasm-component-model-async](https://github.com/microsoft/vscode-extension-samples/tree/main/wasm-component-model-async): same as `wasm-component-model` but executed asynchronously in a worker.
- [wasm-component-model-resource](https://github.com/microsoft/vscode-extension-samples/tree/main/wasm-component-model-resource): using resources to implement a calculator that supports the reverse Polish notation, similar to those used in Hewlett-Packard hand-held calculators.

There are also two blogs post covering VS Code's component model implementation: [Using WebAssembly for Extension Development](https://code.visualstudio.com/blogs/2024/05/08/wasm) and [Using WebAssembly for Extension Development - Part Two](https://code.visualstudio.com/blogs/2024/06/07/wasm-part2)

## Async functions

The `wit2ts` tool understands WIT [async functions](https://github.com/WebAssembly/component-model/blob/main/design/mvp/Explainer.md#async-functions) (freestanding, resource methods and static methods). Async functions are mapped onto TypeScript by wrapping their return type in a `Promise<T>`, so an async `func get() -> string` produces `get: () => Promise<string>` while a synchronous one stays `() => string`.

The runtime implements the synchronous canonical ABI. Async functions are therefore bound like synchronous ones at the core wasm level (which is what e.g. `wit-bindgen`'s default name mangling produces) and the returned value is wrapped into a `Promise` on the host side. This means:

- Async **exports** invoked through the synchronous binding return a `Promise`.
- Async **imports** cannot be served by the synchronous binding: such imports are bound through the asynchronous (worker) binding, which awaits the host function. A synchronous bind of a world that declares async imports is rejected, and `wit2ts` only generates the asynchronous `bind` overload for such worlds so that TypeScript rejects the combination at compile time.

The `future` and `stream` types are not supported by `wit2ts` itself: it does not implement the types or the runtime handle operations they require, so they are rejected with a clear error instead of producing incorrect type mappings. This is a limitation of `wit2ts`, not of the Component Model, which allows these types in both synchronous and asynchronous function signatures (their values are represented as i32 handles in either ABI).

## History

1.0.0 - official release

0.1.0-pre.* - pre-release versions.