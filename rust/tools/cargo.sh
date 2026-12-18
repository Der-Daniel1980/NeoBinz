#!/bin/bash
# Aufruf aus Windows: wsl -e bash /mnt/c/Claude/NeoBinz/rust/tools/cargo.sh <NAME> <cargo-args...>
# NAME trennt die Build-Ordner (parallele Builds blockieren sich sonst gegenseitig).
set -e
. "$HOME/.cargo/env"
export PATH="$HOME/.local/bin:$PATH"
name="$1"; shift
export CARGO_TARGET_DIR="$HOME/nbt-$name"
cd /mnt/c/Claude/NeoBinz/rust
exec cargo "$@"
