#!/bin/sh
# Startet NeoBinz unter Linux und übergibt optional NZB-Dateien.
ROOT="$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)"
exec node "$ROOT/src/main.ts" "$@"
