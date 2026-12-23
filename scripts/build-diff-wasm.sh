#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../src/lib"

# The checked-in module keeps LLVM out of app builds. Override CLANG and
# WASM_LD for versioned tools. Rust toolchains can also supply wasm-ld.
ld=${WASM_LD:-wasm-ld}
if [[ -z ${WASM_LD:-} ]] && ! command -v wasm-ld >/dev/null && command -v rustc >/dev/null; then
  host=$(rustc -vV | awk '/^host:/{print $2}')
  ld="$(rustc --print sysroot)/lib/rustlib/$host/bin/gcc-ld/wasm-ld"
fi
obj=$(mktemp)
trap 'rm -f "$obj"' EXIT
"${CLANG:-clang}" --target=wasm32-unknown-unknown -std=c17 -O3 -Wall -Wextra -Werror \
  -ffreestanding -mbulk-memory -c rivdiff.c -o "$obj"
"$ld" --no-entry --export=snake --export=scores --export=__heap_base --export-memory \
  --strip-all "$obj" -o rivdiff.wasm
chmod 644 rivdiff.wasm
