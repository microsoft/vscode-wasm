# WASI Preview 3 Core Runtime Prototype

This package is the first runtime layer for executing Rust `wasm32-wasip3`
programs in browser hosts. It uses JCO's instantiation output and the browser
implementation of `@bytecodealliance/preview3-shim`.

Build a Rust program and transpile it for the browser:

```sh
cargo build --target wasm32-wasip3 --no-default-features --features feat_wasm
npx @bytecodealliance/jco transpile target/wasm32-wasip3/debug/coreutils.wasm \
  --instantiation async --out-dir wasm/coreutils-preview3
```

The provided coreutils fork currently fails its Preview 3 build before
producing a binary: its filesystem helpers do not yet handle `target_env =
"p3"`.

`runPreview3Command` creates a fresh component instance for each command,
returns its exit code, and disposes the import scope when execution ends.
`createWasiPreview3ImportScope` supplies the standard Preview 3 CLI, clock,
filesystem, random, socket, and HTTP imports. Hosts provide the CLI streams
and filesystem adapter, so workspace access and persistence remain the host's
responsibility.

[bytecodealliance/jco#1898](https://github.com/bytecodealliance/jco/issues/1898)
tracked codegen bugs in JCO's Preview 3 async lowering, including a crash on
the generated stdout path. It closed in jco 1.30.0; `jco@1.42.0` transpiles
and runs a Rust Preview 3 hello-world binary end to end. `src/common/test/
smoke.test.ts` builds and runs such a binary against this package's runtime;
see `test/fixtures/build.sh`.

One related runtime detail: a component's `run` export can resolve before
the host finishes draining stdout/stderr writes the component didn't await.
`createWasiPreview3ImportScope`'s `dispose()` now calls the CLI shim's
`_shutdown()` before the filesystem adapter disposes, so `runPreview3Command`
callers don't need to handle this themselves.

The provided coreutils fork still fails its Preview 3 build before producing
a binary: its filesystem helpers do not yet handle `target_env = "p3"`. That,
and a browser-compatible adapter for VS Code's asynchronous workspace
filesystem API, remain the work needed to connect this prototype to the
Webshell, which still runs its Preview 1 coreutils binary.

Running the package's own test suite needs two things: Node's
`--experimental-wasm-jspi` flag, and a loader that resolves
`@bytecodealliance/preview2-shim`/`preview3-shim` to their browser build.
Plain Node always wins their `"node"` export condition otherwise, which
lacks the stream/filesystem adapters this package needs. `npm test` already
sets up both.
