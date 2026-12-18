#!/bin/bash
# Builds the headless UI harness (if needed) and runs the UI scenarios in light, then dark mode.
# Snapshots go to tests/ui-harness/.build/out-<appearance>/.
#
# usage: tests/ui-harness/run.sh [harness options, e.g. --only search]
set -eo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$HERE/../.." && pwd)"
BUILD="$HERE/.build"
BIN="$BUILD/harness"

mkdir -p "$BUILD"
if [[ ! -x "$BIN" || "$HERE/harness.swift" -nt "$BIN" ]]; then
  echo "Compiling harness.swift…"
  # Absolute source path: the binary locates runtime.js / mock-tauri.js via #filePath.
  swiftc -O -swift-version 5 "$HERE/harness.swift" -o "$BIN"
fi

# Serve ui/ with the same Content-Security-Policy as the real app.
csp_args=()
CSP="$(plutil -extract app.security.csp raw -o - "$ROOT/src-tauri/tauri.conf.json" 2>/dev/null || true)"
[[ -n "$CSP" ]] && csp_args=(--csp "$CSP")

failed=0
results=()
for appearance in light dark; do
  out="$BUILD/out-$appearance"
  rm -rf "$out"
  mkdir -p "$out"
  echo
  echo "################ $appearance ################"
  if "$BIN" "$ROOT/ui" "$out" --appearance "$appearance" "${csp_args[@]}" "$@"; then
    results+=("$appearance: PASS")
  else
    code=$?
    note=""
    if [[ $code == 2 ]]; then note=", global timeout"; fi
    results+=("$appearance: FAIL (exit $code$note)")
    failed=1
  fi
done

echo
echo "================ UI harness summary ================"
printf '  %s\n' "${results[@]}"
echo "  snapshots: $BUILD/out-light/ and $BUILD/out-dark/"
exit $failed
