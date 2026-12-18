#!/bin/bash
# Wie cargo.sh, aber für Windows (x86_64-pc-windows-gnu, Linker über zig).
# Tests laufen über die WSL-Interop als echte Windows-Programme.
# Beispiel: tools/cargo-win.sh core test -p nb-core
set -e
. "$HOME/.cargo/env"
export PATH="$HOME/.local/bin:$PATH"
name="$1"; shift
export CARGO_TARGET_DIR="$HOME/nbt-$name-win"
export CARGO_TARGET_X86_64_PC_WINDOWS_GNU_RUNNER="/mnt/c/Claude/NeoBinz/rust/tools/winrun.sh"
cd /mnt/c/Claude/NeoBinz/rust
sub="$1"; shift
if [ "$sub" = "build" ]; then sub=zigbuild; fi
exec cargo-zigbuild "$sub" --target x86_64-pc-windows-gnu "$@"
