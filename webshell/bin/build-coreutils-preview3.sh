#!/usr/bin/env bash
# Transpiles wasm/coreutils.wasm (the wasip3 coreutils component) with JCO
# so CoreUtils has something to load. The output is gitignored: it's a
# build artifact, and committing it would roughly double this directory's
# size with the same code in core-module form.
set -euo pipefail

cd "$(dirname "$0")/.."
npx --yes @bytecodealliance/jco@latest transpile \
	wasm/coreutils.wasm \
	--instantiation async \
	--out-dir wasm/coreutils-preview3
