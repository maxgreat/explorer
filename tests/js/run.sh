#!/bin/sh
# Runs the frontend unit tests (pure helpers in ui/js/format.js) with JavaScriptCore. No Node needed.
set -eu
JSC=/System/Library/Frameworks/JavaScriptCore.framework/Versions/Current/Helpers/jsc
cd "$(dirname "$0")"
exec "$JSC" -m format.test.mjs
