#!/usr/bin/env bash
# Builds the Rust wasip3 smoke fixture and transpiles it with JCO.
# Run this manually before `npm test -- --grep smoke`; the output is
# gitignored because it's a build artifact, not source.
set -euo pipefail

cd "$(dirname "$0")/hello"
cargo build --target wasm32-wasip3
npx --yes @bytecodealliance/jco@latest transpile \
	target/wasm32-wasip3/debug/p3hello.wasm \
	--instantiation async \
	--out-dir wasm
