# Weiterentwickeln auf einem anderen Rechner

Der ganze Code liegt im GitHub-Repo `Der-Daniel1980/NeoBinz`. Hinweise für Claude Code stehen in
[`CLAUDE.md`](../CLAUDE.md) und werden dort automatisch gelesen.

## Linux (Debian, Ubuntu, Mint)

```sh
# 1. Git und GitHub-CLI, anmelden (öffnet den Browser)
sudo apt install git gh
gh auth login

# 2. Projekt holen – der Ordner ist frei wählbar
gh repo clone Der-Daniel1980/NeoBinz ~/NeoBinz
cd ~/NeoBinz
git config user.name  "Der-Daniel1980"
git config user.email "189788088+Der-Daniel1980@users.noreply.github.com"

# 3. Rust-Werkzeugkette (Rust, zig, cargo-zigbuild; fragt einmal nach dem sudo-Passwort für apt)
bash rust/tools/setup-toolchain.sh

# 4. Node.js ab 22.18, nur für die Tests in tests/, z. B. über NodeSource:
#    https://github.com/nodesource/distributions  (Debian/Ubuntu: Abschnitt „Node.js v24.x“)
node --version
```

Prüfen, ob alles läuft:

```sh
rust/tools/cargo.sh dev test --workspace         # Rust-Tests
rust/tools/cargo.sh dev build -p neobinz
NEOBINZ_BIN=~/nbt-dev/debug/neobinz node --test "tests/*.test.ts"   # Black-Box-Test (braucht par2 und 7zip für alles)
rust/tools/cargo.sh dev run -p neobinz           # NeoBinz starten, Oberfläche auf http://127.0.0.1:6790
```

Ein installiertes NeoBinz nutzt denselben Datenordner `~/.config/neobinz` und denselben Port – vorher beenden oder
mit `--data <ordner> --port <port>` starten.

### Was unter Linux geht – und was nicht
| | Linux |
|---|---|
| Entwickeln, testen, starten | ja |
| Linux-Pakete bauen (`build/linux/build-linux-rust.sh`) | ja |
| Windows-Programm `neobinz.exe` bauen (`rust/tools/cargo-win.sh dev build --release -p neobinz`) | ja |
| Windows-Tests ausführen | nur mit wine (`sudo apt install wine64`) |
| **Windows-Installer** (`NeoBinz-Setup-*.exe`) | **nein** – braucht Windows (`csc.exe` aus .NET Framework) |

Windows-Installer baut man also weiterhin auf einem Windows-Rechner oder lässt sie aus, bis wieder einer verfügbar ist.
**Nicht mit Mono kompilieren:** Solche Setups laufen unter Wine, können aber auf echtem Windows sofort abstürzen, weil Mono
Methoden kennt, die im .NET Framework fehlen (so geschehen bei 0.7.2 und 0.7.3). Die Buildskripte prüfen das fertige Setup mit
`build\windows\check-setup.ps1`; damit lässt sich auch eine heruntergeladene Setup-Datei prüfen, ohne sie zu starten.

## Windows (mit WSL)

1. Git und GitHub-CLI: `winget install Git.Git GitHub.cli`, dann `gh auth login`.
2. `gh repo clone Der-Daniel1980/NeoBinz C:\Claude\NeoBinz` (Ordner frei wählbar), `user.email` wie oben setzen.
3. WSL mit Ubuntu (`wsl --install -d Ubuntu`), darin `bash /mnt/c/Claude/NeoBinz/rust/tools/setup-toolchain.sh`.
4. Node.js ab 22.18 für Windows, nur für die Tests (`winget install OpenJS.NodeJS.LTS`).
5. Installer: `powershell -ExecutionPolicy Bypass -File build\build-windows-rust.ps1`, alles für ein Release: `build\build-release.ps1`.

## Einstellungen mitnehmen
Die eigenen NeoBinz-Einstellungen (Server, Passwörter, Indexer-Schlüssel) sind **nicht** im Repo. Sie stehen in
`config.json` im Datenordner (Windows `%APPDATA%\NeoBinz`, Linux `~/.config/neobinz`).

Ab Version 0.6.0 geht das über die Oberfläche: **Einstellungen → Sichern & Übertragen**.
1. Auf dem alten Rechner „Einstellungen exportieren…“: Bereiche ankreuzen (Server, Indexer, Ordner, Nachbearbeitung,
   Werkzeuge, Oberfläche), „Passwörter und API-Schlüssel mitnehmen“ und „Datei mit Passwort verschlüsseln“ wählen.
   Ergebnis: `neobinz-einstellungen-JJJJ-MM-TT.json` im Download-Ordner des Browsers (z. B. in Nextcloud ablegen).
2. Auf dem neuen Rechner „Einstellungen importieren…“: Datei wählen, Passwort eingeben, Bereiche wählen.
   Ordner und Programme, die es dort nicht gibt (etwa `E:\…` unter Linux), werden ausgelassen und in einer
   Meldung genannt – die bisherigen bleiben. Fehlende Passwörter werden von gleichen Servern übernommen.

Verschlüsselung: PBKDF2-SHA256 (600 000 Runden) + AES-256-GCM. Dateien der früheren Node-Ausgabe
lassen sich weiter importieren (`rust/app/src/transfer.rs`, Beispiel in `tests/fixtures/`).
