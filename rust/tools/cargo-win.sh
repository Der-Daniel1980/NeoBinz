#!/bin/bash
# Wie cargo.sh, aber für Windows (x86_64-pc-windows-gnu, Linker über zig, Build mit cargo-zigbuild).
# Bauen geht unter Linux und WSL; Tests laufen in WSL als echte Windows-Programme, unter Linux über wine.
# Beispiel: rust/tools/cargo-win.sh core test -p nb-core
set -e
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
[ -f "$HOME/.cargo/env" ] && . "$HOME/.cargo/env"
export PATH="$HOME/.local/bin:$PATH"
name="$1"; shift
export CARGO_TARGET_DIR="$HOME/nbt-$name-win"
export CARGO_TARGET_X86_64_PC_WINDOWS_GNU_RUNNER="$here/winrun.sh"
cd "$here/.."
sub="$1"; shift
if [ "$sub" = "build" ]; then sub=zigbuild; fi
exec cargo-zigbuild "$sub" --target x86_64-pc-windows-gnu "$@"
