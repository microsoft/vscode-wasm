#!/usr/bin/env bash
# Transpiles the Webshell's wasip3 coreutils component with JCO so
# coreutils.test.ts can run it against this package's runtime. The output is
# gitignored because it's a build artifact, not source.
set -euo pipefail

cd "$(dirname "$0")"
npx --yes @bytecodealliance/jco@latest transpile \
	../../../../../../webshell/wasm/coreutils.wasm \
	--instantiation async \
	--out-dir coreutils-wasm
