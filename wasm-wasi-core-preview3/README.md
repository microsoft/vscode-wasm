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

JCO's current Preview 3 async lowering has known code-generation issues. A
Rust Preview 3 hello-world binary transpiles, but its generated stdout path
fails at runtime (`FutureReadableEnd` is undefined); see
[bytecodealliance/jco#1898](https://github.com/bytecodealliance/jco/issues/1898).
This prototype is therefore not yet ready to replace the Webshell runtime.

The existing Webshell still runs its Preview 1 coreutils binary. Connecting
this prototype to the Webshell requires a browser-compatible adapter for VS
Code's asynchronous workspace filesystem API.
