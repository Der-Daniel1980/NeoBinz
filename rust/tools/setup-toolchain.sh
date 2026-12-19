#!/bin/bash
# Richtet die Rust-Werkzeugkette für NeoBinz ein – unter Linux (Debian/Ubuntu/Mint) und in WSL gleich.
# Alles landet im Benutzerordner (~/.cargo, ~/.rustup, ~/.local); nur die apt-Pakete brauchen sudo.
#   Rust (rustup, stabil) + Ziele x86_64-unknown-linux-gnu und x86_64-pc-windows-gnu
#   zig 0.14.1 als Linker (Linux-Programme laufen damit ab glibc 2.28, Windows-Programme ohne MinGW)
#   cargo-zigbuild (Windows-Build)
# Danach: rust/tools/cargo.sh dev test --workspace
set -euo pipefail
ZIG_VERSION="0.14.1"

if command -v apt-get >/dev/null 2>&1; then
  need=()
  for p in curl xz-utils tar dpkg-dev; do dpkg -s "$p" >/dev/null 2>&1 || need+=("$p"); done
  if [ ${#need[@]} -gt 0 ]; then
    echo "Installiere Pakete: ${need[*]} (sudo)"
    sudo apt-get update -qq && sudo apt-get install -y -qq "${need[@]}"
  fi
  # Für die Tests mit echten Werkzeugen (fehlen sie, werden diese Tests übersprungen)
  for p in par2 7zip; do
    dpkg -s "$p" >/dev/null 2>&1 || sudo apt-get install -y -qq "$p" || echo "Hinweis: Paket $p nicht installierbar – Tests damit werden übersprungen"
  done
fi

if [ ! -x "$HOME/.cargo/bin/rustup" ]; then
  echo "Installiere Rust (rustup)"
  curl -fsSL --proto '=https' --tlsv1.2 https://sh.rustup.rs | sh -s -- -y --profile minimal --component clippy,rustfmt
fi
. "$HOME/.cargo/env"
rustup target add x86_64-unknown-linux-gnu x86_64-pc-windows-gnu

mkdir -p "$HOME/.local/bin"
export PATH="$HOME/.local/bin:$PATH"
if [ "$("$HOME/.local/zig/zig" version 2>/dev/null || true)" != "$ZIG_VERSION" ]; then
  echo "Installiere zig $ZIG_VERSION"
  tmp="$(mktemp -d)"
  curl -fsSL --proto '=https' -o "$tmp/zig.tar.xz" "https://ziglang.org/download/$ZIG_VERSION/zig-x86_64-linux-$ZIG_VERSION.tar.xz"
  rm -rf "$HOME/.local/zig" && mkdir -p "$HOME/.local/zig"
  tar -C "$HOME/.local/zig" --strip-components=1 -xJf "$tmp/zig.tar.xz"
  rm -rf "$tmp"
fi
ln -sf "$HOME/.local/zig/zig" "$HOME/.local/bin/zig"

# cc-Ersatz über zig: Linux-Programme gegen glibc 2.28, Optionen filtern, die zig cc nicht kennt
cat > "$HOME/.local/bin/zigcc" <<'ZIGCC'
#!/bin/bash
# cc-Ersatz über zig (kein gcc nötig). Filtert Optionen, die zig cc nicht kennt.
args=()
for a in "$@"; do
  case "$a" in
    -B*|-nodefaultlibs|-fuse-ld=lld|--target=*) ;;
    -lgcc_s) args+=("-lunwind");;
    *) args+=("$a");;
  esac
done
exec "$HOME/.local/zig/zig" cc -target x86_64-linux-gnu.2.28 "${args[@]}"
ZIGCC
chmod +x "$HOME/.local/bin/zigcc"
cp "$HOME/.local/bin/zigcc" "$HOME/.local/bin/cc"

# Linker für Linux-Ziele eintragen (vorhandene ~/.cargo/config.toml bleibt sonst unverändert)
cfg="$HOME/.cargo/config.toml"
if ! grep -q 'x86_64-unknown-linux-gnu' "$cfg" 2>/dev/null; then
  printf '\n[target.x86_64-unknown-linux-gnu]\nlinker = "%s"\n' "$HOME/.local/bin/zigcc" >> "$cfg"
fi

command -v cargo-zigbuild >/dev/null 2>&1 || cargo install --locked cargo-zigbuild

echo
echo "Fertig: $(rustc --version), zig $(zig version), $(cargo-zigbuild --version 2>/dev/null | head -n1)"
echo "Test: $(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/cargo.sh dev test --workspace"
