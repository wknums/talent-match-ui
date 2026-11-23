#!/usr/bin/env bash
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
source "$SCRIPT_DIR/../lib/common.sh"
node --test "$(to_native_script_path "$SCRIPT_DIR/entra-administration-transition.test.mjs")" \
  "$(to_native_script_path "$SCRIPT_DIR/sql-administration-journal.test.mjs")" \
  "$(to_native_script_path "$SCRIPT_DIR/administration-foundation.test.mjs")" \
  "$(to_native_script_path "$SCRIPT_DIR/deployment-diagnostics.test.mjs")" \
  "$(to_native_script_path "$SCRIPT_DIR/administration-async.test.mjs")"
