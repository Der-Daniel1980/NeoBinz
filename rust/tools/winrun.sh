#!/bin/bash
# Cargo-Runner für Windows-Testprogramme: in WSL über die Windows-Interop (Kopie in %TEMP%\nbt-win,
# damit Windows-Pfade stimmen), unter Linux über wine.
set -e
exe="$1"; shift
if grep -qi microsoft /proc/version 2>/dev/null; then
  win_tmp="$(cd /mnt/c && cmd.exe /c 'echo %TEMP%' 2>/dev/null | tr -d '\r')"
  d="$(wslpath -u "$win_tmp")/nbt-win"
  mkdir -p "$d"
  cp "$exe" "$d/"
  cd "$d"
  exec "./$(basename "$exe")" "$@"
elif command -v wine >/dev/null 2>&1; then
  exec wine "$exe" "$@"
else
  echo "Windows-Tests brauchen WSL oder wine (sudo apt install wine64). Bauen geht auch ohne: cargo-win.sh <NAME> build ..." >&2
  exit 1
fi
