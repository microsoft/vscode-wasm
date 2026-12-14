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

# jco emits coreutils.js using import/export syntax but without a .mjs extension.
# Node decides CommonJS vs ESM per-file from the nearest package.json's "type" field,
# not from the ES module syntax it contains, and only falls back to sniffing the syntax
# itself on newer Node versions (--experimental-detect-module). Without this marker, the
# desktop extension host's dynamic import() of coreutils.js fails to parse on any older
# Node build, even though the same file loads fine in a browser.
echo '{"type":"module"}' > wasm/coreutils-preview3/package.json
