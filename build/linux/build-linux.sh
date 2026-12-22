#!/bin/sh
# Baut die Linux-Pakete (x86_64):
#   dist/neobinz-node_<Version>_amd64.deb            – Debian/Ubuntu/Mint (apt install ./neobinz-node_…deb)
#   dist/neobinz-node-<Version>-linux-x64.tar.gz     – alle anderen Distributionen (./install.sh, ohne root)
# Beide enthalten eine eigene Node.js-Laufzeit, damit keine passende Node-Version installiert sein muss.
#
# Benötigt: sh, tar, xz, dpkg-deb (für .deb), sha256sum.
# Node-Laufzeit: build/cache/node-v<NODE>-linux-x64.tar.xz – fehlt sie, wird sie nur mit --download
# von nodejs.org geladen und gegen SHASUMS256.txt geprüft.
set -eu

HERE="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
ROOT="$(CDPATH= cd -- "$HERE/../.." && pwd)"
VERSION="$(sed -n 's/^ *"version": *"\([^"]*\)".*/\1/p' "$ROOT/package.json" | head -n1)"
NODE_VERSION="${NODE_VERSION:-24.22.3}"
NODE_TAR="node-v$NODE_VERSION-linux-x64.tar.xz"
CACHE="$ROOT/build/cache"
OUT="$ROOT/dist"
# Arbeitsordner im Linux-Dateisystem (auf /mnt/c bzw. Windows-Laufwerken stimmen die Dateirechte nicht)
WORK="$(mktemp -d "${TMPDIR:-/tmp}/neobinz-build.XXXXXX")"
trap 'rm -rf "$WORK"' EXIT

mkdir -p "$CACHE" "$OUT"
if [ ! -f "$CACHE/$NODE_TAR" ]; then
  if [ "${1:-}" != "--download" ]; then
    echo "Node-Laufzeit fehlt: $CACHE/$NODE_TAR" >&2
    echo "Entweder die Datei von https://nodejs.org/dist/v$NODE_VERSION/ dort ablegen" >&2
    echo "oder dieses Skript mit --download starten." >&2
    exit 2
  fi
  echo "Lade $NODE_TAR von nodejs.org …"
  curl -fL --proto '=https' -o "$CACHE/$NODE_TAR.tmp" "https://nodejs.org/dist/v$NODE_VERSION/$NODE_TAR"
  curl -fL --proto '=https' -o "$CACHE/SHASUMS256-$NODE_VERSION.txt" "https://nodejs.org/dist/v$NODE_VERSION/SHASUMS256.txt"
  expected="$(grep " $NODE_TAR\$" "$CACHE/SHASUMS256-$NODE_VERSION.txt" | cut -d' ' -f1)"
  actual="$(sha256sum "$CACHE/$NODE_TAR.tmp" | cut -d' ' -f1)"
  if [ -z "$expected" ] || [ "$expected" != "$actual" ]; then
    rm -f "$CACHE/$NODE_TAR.tmp"
    echo "Prüfsumme der Node-Laufzeit stimmt nicht – Abbruch." >&2
    exit 1
  fi
  mv "$CACHE/$NODE_TAR.tmp" "$CACHE/$NODE_TAR"
fi

echo "NeoBinz $VERSION – Linux-Pakete werden gebaut (Node $NODE_VERSION)"
APPROOT="$WORK/neobinz"            # Inhalt von /opt/neobinz bzw. ~/.local/opt/neobinz
mkdir -p "$APPROOT/app" "$APPROOT/runtime"
umask 022

# Programmdateien (par2/7-Zip kommen unter Linux aus den Paketquellen, die Windows-.exe bleiben draußen)
for d in src ui bin docs; do cp -R "$ROOT/$d" "$APPROOT/app/$d"; done
cp "$ROOT/package.json" "$ROOT/README.md" "$APPROOT/app/"
mkdir -p "$APPROOT/licenses"
cp "$ROOT/LICENSE" "$APPROOT/licenses/LICENSE.txt"
cp "$ROOT/THIRD-PARTY-LICENSES.md" "$APPROOT/licenses/"
cp "$ROOT/build/icon/icon-256.png" "$APPROOT/neobinz.png"
# Rechte vereinheitlichen (Dateien von Windows-Laufwerken kommen sonst als 777 an)
find "$APPROOT" -type d -exec chmod 755 {} +
find "$APPROOT" -type f -exec chmod 644 {} +
chmod 755 "$APPROOT/app/bin/neobinz.sh"

# Node-Laufzeit (nur bin/node und Lizenz)
tar -xJf "$CACHE/$NODE_TAR" -C "$WORK"
mkdir -p "$APPROOT/runtime/bin"
cp "$WORK/node-v$NODE_VERSION-linux-x64/bin/node" "$APPROOT/runtime/bin/node"
cp "$WORK/node-v$NODE_VERSION-linux-x64/LICENSE" "$APPROOT/runtime/NODE-LICENSE"
rm -rf "$WORK/node-v$NODE_VERSION-linux-x64"
chmod 755 "$APPROOT/runtime/bin/node"

# Starter: löst Symlinks auf (/usr/bin/neobinz → /opt/neobinz/neobinz)
cat > "$APPROOT/neobinz" <<'EOF'
#!/bin/sh
# NeoBinz starten; NZB-Dateien als Argumente werden an eine laufende Instanz übergeben.
SELF="$(readlink -f -- "$0")"
DIR="$(dirname -- "$SELF")"
exec "$DIR/runtime/bin/node" "$DIR/app/src/main.ts" "$@"
EOF
chmod 755 "$APPROOT/neobinz"

MIME_XML='<?xml version="1.0" encoding="UTF-8"?>
<mime-info xmlns="http://www.freedesktop.org/standards/shared-mime-info">
  <mime-type type="application/x-nzb">
    <comment>NZB file</comment>
    <comment xml:lang="de">NZB-Datei</comment>
    <glob pattern="*.nzb"/>
  </mime-type>
</mime-info>'

desktop_file() { # $1 = Exec-Befehl
  cat <<EOF
[Desktop Entry]
Type=Application
Name=NeoBinz
GenericName=Usenet-Downloader
Comment=NZB-Dateien herunterladen
Exec=$1 %F
Icon=neobinz
Terminal=false
MimeType=application/x-nzb;
Categories=Network;FileTransfer;
StartupNotify=false
EOF
}

# ------------------------------------------------------------------ .deb
if command -v dpkg-deb >/dev/null 2>&1; then
  DEB="$WORK/deb"
  mkdir -p "$DEB/DEBIAN" "$DEB/opt" "$DEB/usr/bin" "$DEB/usr/share/applications" "$DEB/usr/share/mime/packages" \
           "$DEB/usr/share/icons/hicolor/scalable/apps"
  cp -R "$APPROOT" "$DEB/opt/neobinz"
  ln -s /opt/neobinz/neobinz "$DEB/usr/bin/neobinz"
  mkdir -p "$DEB/usr/share/doc/neobinz"
  { cat "$ROOT/LICENSE"; printf '\nFremde Bestandteile: /opt/neobinz/licenses\n'; } > "$DEB/usr/share/doc/neobinz/copyright"
  desktop_file /usr/bin/neobinz > "$DEB/usr/share/applications/neobinz.desktop"
  printf '%s\n' "$MIME_XML" > "$DEB/usr/share/mime/packages/neobinz.xml"
  cp "$ROOT/ui/icon.svg" "$DEB/usr/share/icons/hicolor/scalable/apps/neobinz.svg"
  for n in 16 24 32 48 64 128 256; do
    mkdir -p "$DEB/usr/share/icons/hicolor/${n}x${n}/apps"
    cp "$ROOT/build/icon/icon-$n.png" "$DEB/usr/share/icons/hicolor/${n}x${n}/apps/neobinz.png"
  done
  find "$DEB/usr" -type f -exec chmod 644 {} +
  SIZE_KB="$(du -sk "$DEB" | cut -f1)"
  cat > "$DEB/DEBIAN/control" <<EOF
Package: neobinz
Version: $VERSION
Architecture: amd64
Maintainer: NeoBinz <neobinz@localhost>
Installed-Size: $SIZE_KB
Depends: libc6 (>= 2.28), libstdc++6
Recommends: par2 | par2cmdline-turbo, 7zip | p7zip-full
Suggests: unrar, chromium | chromium-browser | google-chrome-stable | microsoft-edge-stable
Section: net
Priority: optional
Description: Usenet-Downloader für NZB-Dateien
 NeoBinz lädt NZB-Dateien von Usenet-Servern (SSL, mehrere Server, Backup),
 prüft und repariert sie mit par2 und entpackt sie mit 7-Zip. Bedienung im
 Browser-Fenster; NZB-Monkey kann über die SABnzbd-kompatible API senden.
EOF
  cat > "$DEB/DEBIAN/postinst" <<'EOF'
#!/bin/sh
set -e
command -v update-mime-database >/dev/null && update-mime-database /usr/share/mime || true
command -v update-desktop-database >/dev/null && update-desktop-database -q /usr/share/applications || true
command -v gtk-update-icon-cache >/dev/null && gtk-update-icon-cache -q -t /usr/share/icons/hicolor || true
exit 0
EOF
  cp "$DEB/DEBIAN/postinst" "$DEB/DEBIAN/postrm"
  chmod 755 "$DEB/DEBIAN/postinst" "$DEB/DEBIAN/postrm"
  find "$DEB" -type d -exec chmod 755 {} +
  dpkg-deb --root-owner-group -Zxz --build "$DEB" "$OUT/neobinz-node_${VERSION}_amd64.deb" >/dev/null
  echo "Fertig: $OUT/neobinz-node_${VERSION}_amd64.deb"
else
  echo "dpkg-deb fehlt – .deb wird übersprungen" >&2
fi

# ------------------------------------------------------------------ tar.gz mit install.sh (ohne root)
TGZ="$WORK/neobinz-$VERSION-linux-x64"
mkdir -p "$TGZ"
cp -R "$APPROOT" "$TGZ/neobinz"
cp "$ROOT/ui/icon.svg" "$TGZ/neobinz/neobinz.svg"
printf '%s\n' "$MIME_XML" > "$TGZ/neobinz/neobinz-mime.xml"
cat > "$TGZ/install.sh" <<'EOF'
#!/bin/sh
# Installiert NeoBinz für den aktuellen Benutzer (ohne root) nach ~/.local
set -eu
SRC="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)/neobinz"
DATA="${XDG_DATA_HOME:-$HOME/.local/share}"
DEST="$HOME/.local/opt/neobinz"
BIN="$HOME/.local/bin"
# laufende Instanz beenden (Port aus der Konfiguration, sonst 6790)
CFG="${XDG_CONFIG_HOME:-$HOME/.config}/neobinz/config.json"
# >>> neobinz-port (Port aus dem "ui"-Objekt der Konfiguration, sonst 6790; Test: tests/install-port.test.ts)
PORT=""
if [ -f "$CFG" ]; then
  if command -v python3 >/dev/null 2>&1; then
    PORT="$(python3 -c 'import json,sys;print(json.load(open(sys.argv[1]))["ui"]["port"])' "$CFG" 2>/dev/null || true)"
  fi
  case "$PORT" in
    ''|*[!0-9]*)
      # ohne python3: erst ab der Zeile mit "ui": { das erste "port": nehmen (Server-Ports davor zählen nicht)
      PORT="$(awk '
        !ui { i = index($0, "\"ui\""); if (!i) next; r = substr($0, i + 4); if (r !~ /^[ \t]*:[ \t]*\{/) next; ui = 1; $0 = r }
        ui && match($0, /"port"[ \t]*:[ \t]*[0-9]+/) { s = substr($0, RSTART, RLENGTH); sub(/^"port"[ \t]*:[ \t]*/, "", s); print s; exit }
      ' "$CFG" 2>/dev/null || true)"
      ;;
  esac
fi
case "$PORT" in ''|*[!0-9]*) PORT=6790 ;; esac
# <<< neobinz-port
# >>> neobinz-stop (laufende Instanz beenden und bis zu 15 s warten, bis sie nicht mehr antwortet)
if curl -s -m 3 -X POST -H 'X-NeoBinz: 1' "http://127.0.0.1:$PORT/api/shutdown" >/dev/null 2>&1; then
  i=0
  while [ "$i" -lt 15 ] && curl -s -m 1 -H 'X-NeoBinz: 1' "http://127.0.0.1:$PORT/api/ping" >/dev/null 2>&1; do
    sleep 1
    i=$((i + 1))
  done
fi
# <<< neobinz-stop
rm -rf "$DEST"
mkdir -p "$DEST" "$BIN" "$DATA/applications" "$DATA/mime/packages" "$DATA/icons/hicolor/scalable/apps" "$DATA/icons/hicolor/256x256/apps"
cp -R "$SRC/." "$DEST/"
ln -sf "$DEST/neobinz" "$BIN/neobinz"
cp "$SRC/neobinz-mime.xml" "$DATA/mime/packages/neobinz.xml"
cp "$SRC/neobinz.svg" "$DATA/icons/hicolor/scalable/apps/neobinz.svg"
cp "$SRC/neobinz.png" "$DATA/icons/hicolor/256x256/apps/neobinz.png"
cat > "$DATA/applications/neobinz.desktop" <<DESK
[Desktop Entry]
Type=Application
Name=NeoBinz
GenericName=Usenet-Downloader
Comment=NZB-Dateien herunterladen
Exec="$DEST/neobinz" %F
Icon=neobinz
Terminal=false
MimeType=application/x-nzb;
Categories=Network;FileTransfer;
StartupNotify=false
DESK
command -v update-mime-database >/dev/null && update-mime-database "$DATA/mime" || true
command -v update-desktop-database >/dev/null && update-desktop-database -q "$DATA/applications" || true
command -v xdg-mime >/dev/null && xdg-mime default neobinz.desktop application/x-nzb || true
echo "NeoBinz wurde nach $DEST installiert."
echo "Start: Anwendungsmenü → NeoBinz, oder im Terminal: neobinz"
# >>> neobinz-hinweise (fehlende Werkzeuge und Browser; Paketbefehle je nach System)
has7z=0; for t in 7z 7zz /home/linuxbrew/.linuxbrew/bin/7zz "$HOME/.linuxbrew/bin/7zz"; do command -v "$t" >/dev/null 2>&1 && has7z=1; done
haspar2=0; for t in par2 /home/linuxbrew/.linuxbrew/bin/par2 "$HOME/.linuxbrew/bin/par2"; do command -v "$t" >/dev/null 2>&1 && haspar2=1; done
if [ "$has7z" = 0 ] || [ "$haspar2" = 0 ]; then
  echo ""
  echo "Hinweis: Für Reparatur und Entpacken fehlen par2 und/oder 7-Zip. Installieren mit:"
  if [ -e /run/ostree-booted ]; then
    echo "  rpm-ostree install par2cmdline 7zip     (Bazzite/Silverblue, danach neu starten)"
    command -v brew >/dev/null 2>&1 && echo "  oder ohne Neustart: brew install par2 sevenzip"
  elif command -v dnf >/dev/null 2>&1; then
    echo "  sudo dnf install par2cmdline 7zip"
  elif command -v apt-get >/dev/null 2>&1; then
    echo "  sudo apt install par2 7zip"
  elif command -v pacman >/dev/null 2>&1; then
    echo "  sudo pacman -S par2cmdline 7zip"
  elif command -v zypper >/dev/null 2>&1; then
    echo "  sudo zypper install par2cmdline 7zip"
  else
    echo "  par2 (par2cmdline) und 7-Zip über die Paketverwaltung des Systems"
  fi
fi
browser=0
for b in chromium chromium-browser google-chrome google-chrome-stable microsoft-edge brave-browser; do command -v "$b" >/dev/null 2>&1 && browser=1; done
for id in com.google.Chrome org.chromium.Chromium com.microsoft.Edge com.brave.Browser io.github.ungoogled_software.ungoogled_chromium; do
  [ -e "${XDG_DATA_HOME:-$HOME/.local/share}/flatpak/exports/bin/$id" ] || [ -e "/var/lib/flatpak/exports/bin/$id" ] && browser=1
done
if [ "$browser" = 0 ]; then
  echo ""
  echo "Hinweis: Für ein eigenes NeoBinz-Fenster wird Chrome, Chromium, Edge oder Brave gebraucht (auch als Flatpak)."
  echo "  Ohne öffnet sich NeoBinz als Tab im Standardbrowser. Zum Beispiel:"
  echo "  flatpak install flathub org.chromium.Chromium"
fi
# <<< neobinz-hinweise
EOF
cat > "$TGZ/uninstall.sh" <<'EOF'
#!/bin/sh
# Entfernt NeoBinz aus ~/.local (Einstellungen in ~/.config/neobinz bleiben erhalten)
set -eu
DATA="${XDG_DATA_HOME:-$HOME/.local/share}"
CFG="${XDG_CONFIG_HOME:-$HOME/.config}/neobinz/config.json"
# >>> neobinz-port (Port aus dem "ui"-Objekt der Konfiguration, sonst 6790; Test: tests/install-port.test.ts)
PORT=""
if [ -f "$CFG" ]; then
  if command -v python3 >/dev/null 2>&1; then
    PORT="$(python3 -c 'import json,sys;print(json.load(open(sys.argv[1]))["ui"]["port"])' "$CFG" 2>/dev/null || true)"
  fi
  case "$PORT" in
    ''|*[!0-9]*)
      # ohne python3: erst ab der Zeile mit "ui": { das erste "port": nehmen (Server-Ports davor zählen nicht)
      PORT="$(awk '
        !ui { i = index($0, "\"ui\""); if (!i) next; r = substr($0, i + 4); if (r !~ /^[ \t]*:[ \t]*\{/) next; ui = 1; $0 = r }
        ui && match($0, /"port"[ \t]*:[ \t]*[0-9]+/) { s = substr($0, RSTART, RLENGTH); sub(/^"port"[ \t]*:[ \t]*/, "", s); print s; exit }
      ' "$CFG" 2>/dev/null || true)"
      ;;
  esac
fi
case "$PORT" in ''|*[!0-9]*) PORT=6790 ;; esac
# <<< neobinz-port
# >>> neobinz-stop (laufende Instanz beenden und bis zu 15 s warten, bis sie nicht mehr antwortet)
if curl -s -m 3 -X POST -H 'X-NeoBinz: 1' "http://127.0.0.1:$PORT/api/shutdown" >/dev/null 2>&1; then
  i=0
  while [ "$i" -lt 15 ] && curl -s -m 1 -H 'X-NeoBinz: 1' "http://127.0.0.1:$PORT/api/ping" >/dev/null 2>&1; do
    sleep 1
    i=$((i + 1))
  done
fi
# <<< neobinz-stop
rm -rf "$HOME/.local/opt/neobinz"
rm -f "$HOME/.local/bin/neobinz" "$DATA/applications/neobinz.desktop" "$DATA/mime/packages/neobinz.xml" \
      "$DATA/icons/hicolor/scalable/apps/neobinz.svg" "$DATA/icons/hicolor/256x256/apps/neobinz.png"
command -v update-mime-database >/dev/null && update-mime-database "$DATA/mime" || true
command -v update-desktop-database >/dev/null && update-desktop-database -q "$DATA/applications" || true
echo "NeoBinz wurde entfernt. Einstellungen: ${XDG_CONFIG_HOME:-$HOME/.config}/neobinz (bei Bedarf selbst löschen)."
EOF
chmod 755 "$TGZ/install.sh" "$TGZ/uninstall.sh"
tar -C "$WORK" -czf "$OUT/neobinz-node-$VERSION-linux-x64.tar.gz" "neobinz-$VERSION-linux-x64"
echo "Fertig: $OUT/neobinz-node-$VERSION-linux-x64.tar.gz"
