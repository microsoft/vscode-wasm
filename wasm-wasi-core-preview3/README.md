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

The Webshell's coreutils fork now builds for `wasm32-wasip3` and runs end to
end against this runtime, including through the filesystem adapter. See
`src/common/test/coreutils.test.ts`; build its fixture first with
`test/fixtures/build-coreutils.sh`. That binary mixes wasi 0.3 imports with
wasi 0.2 compat ones (`wasi:cli/stderr`, `wasi:io/error`, `wasi:io/streams`,
`wasi:random/random`). Some crates in its dependency graph (e.g. `getrandom`)
haven't migrated to 0.3 yet. Within one core module, both versions collapse
to the same unversioned import name as their 0.3 counterpart.
`createWasiPreview3ImportScope` merges both shapes into one object for each
colliding name, rather than supplying only the 0.3 one.

The Webshell's coreutils command handlers (`webshell/src/common/coreUtils.ts`)
now run entirely on this runtime; there's no Preview 1 coreutils path left.
`AsyncDirectoryFilesystemAdapter` (`src/common/asyncDirectoryFilesystem.ts`)
is the browser-filesystem-adapter piece that made this possible. It mirrors
a whole subtree from an asynchronous host directory (an `AsyncDirectoryHandle`
- OPFS, VS Code's workspace fs, or similar) into memory once. Every guest
`Descriptor` op then runs synchronously against `InMemoryFilesystemAdapter`,
and mutations persist back to the host on `dispose()`. The Webshell's own
`VscodeDirectoryHandle` (`webshell/src/common/wasip3Filesystem.ts`)
implements that interface against `vscode.workspace.fs`.

Stdin still isn't wired up for the Webshell: `WasmPseudoterminal` only
exposes an async `read`, while `AsyncDirectoryFilesystemAdapter`'s
load-once-and-flush-on-dispose model assumes a synchronous `blockingRead`.
Commands that fall back to reading stdin when given no file argument (e.g.
`cat`, `wc`) see immediate EOF instead of blocking on terminal input.

Running the package's own test suite needs two things: Node's
`--experimental-wasm-jspi` flag, and a loader that resolves
`@bytecodealliance/preview2-shim`/`preview3-shim` to their browser build.
Plain Node always wins their `"node"` export condition otherwise, which
lacks the stream/filesystem adapters this package needs. `npm test` already
sets up both.
