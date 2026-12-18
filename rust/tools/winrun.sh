#!/bin/bash
# Cargo-Runner: führt ein Windows-Testprogramm über die WSL-Interop unter Windows aus.
set -e
exe="$1"; shift
d="/mnt/c/Users/danie/AppData/Local/Temp/nbt-win"
mkdir -p "$d"
cp "$exe" "$d/"
cd "$d"
exec "./$(basename "$exe")" "$@"
