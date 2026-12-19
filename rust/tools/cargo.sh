#!/bin/bash
# cargo mit eigenem Build-Ordner pro NAME (parallele Builds blockieren sich sonst gegenseitig).
# Linux:          rust/tools/cargo.sh <NAME> <cargo-args...>
# Windows (WSL):  wsl -e bash <WSL-Pfad zum Repo>/rust/tools/cargo.sh <NAME> <cargo-args...>
# Einrichtung der Werkzeuge: rust/tools/setup-toolchain.sh
set -e
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
[ -f "$HOME/.cargo/env" ] && . "$HOME/.cargo/env"
export PATH="$HOME/.local/bin:$PATH"
name="$1"; shift
export CARGO_TARGET_DIR="$HOME/nbt-$name"
cd "$here/.."
exec cargo "$@"
