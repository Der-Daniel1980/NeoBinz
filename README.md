# NeoBinz

Moderner, einfacher Usenet-NZB-Downloader für **Windows und Linux**, inspiriert von Alt.Binz.

- NZB ins Fenster ziehen → NeoBinz lädt, prüft, repariert (par2) und entpackt (RAR/7z/ZIP) automatisch.
- Verschleierte (obfuskierte) Veröffentlichungen werden über par2 korrekt umbenannt.
- Reparaturdaten (par2-Volumes) werden **nur geladen, wenn wirklich Artikel fehlen** – spart Bandbreite.
- Backup-Server: fehlende Artikel werden automatisch beim nächsten Server versucht.
- **Mehrkern-Nutzung:** yEnc-Dekodierung parallel auf mehreren Kernen, par2 mit allen Kernen (`-t`) und
  mehreren Dateien parallel (`-T`), 7-Zip mit `-mmt`. Nachbearbeitung läuft parallel zum nächsten Download.
- Passwort aus NZB (`<meta type="password">`) oder aus dem Dateinamen (`Name{{passwort}}.nzb`).
- Moderne TLS-Verbindung (rustls bzw. Node.js).
- **NZB-Monkey-Integration** über eine SABnzbd-kompatible Schnittstelle.

## Zwei Ausgaben: Rust (empfohlen) und Node

Ab Version 0.4.0 gibt es NeoBinz als **Rust-Programm**: eine einzige ausführbare Datei, keine
Node-Laufzeit, schneller Start und wenig Speicher. Oberfläche, Bedienung, HTTP-API, NZB-Monkey-
und KI-Schnittstelle sind identisch; beide Ausgaben nutzen denselben Datenordner (Einstellungen,
Warteschlange und Verlauf werden übernommen). Die Installationspakete ab 0.4.0 enthalten die
Rust-Ausgabe; der Node-Quelltext unter `src/` bleibt als Referenz und für Entwicklung erhalten.
Quelltext der Rust-Ausgabe: [`rust/`](rust/) (Cargo-Workspace).

## Installation

**Windows:** `NeoBinz-Setup-<Version>.exe` starten → „Installieren“. Keine Administratorrechte nötig; par2 (mehrkernfähig), 7-Zip und NZB-Monkey sind enthalten. Eine vorhandene Installation (auch die Node-Ausgabe) wird ersetzt, Einstellungen und Warteschlange bleiben. Der Installer legt Startmenü-/Desktop-Verknüpfung an und verknüpft auf Wunsch `.nzb`-Dateien mit NeoBinz. Deinstallieren über *Einstellungen → Apps → NeoBinz* (Einstellungen und Downloads bleiben auf Wunsch erhalten).
Beim ersten Start übernimmt NeoBinz vorhandene **Alt.Binz-Einstellungen** (Ordner, Nachbearbeitung, Server – ohne Passwörter). Die Passwörter trägst du unter *Einstellungen → Server* selbst ein.
Der Reiter *Statistik* zeigt die geladene Datenmenge insgesamt und je Monat (gespeichert in `stats.json` im Datenordner; bleibt bei Updates erhalten).

Unter *Einstellungen → Sichern & Übertragen* lassen sich die Einstellungen als Datei exportieren und auf einem anderen Rechner (auch Linux ↔ Windows) importieren – wahlweise mit Passwörtern und mit Passwort verschlüsselt.

**Linux (x86_64):**
- 📖 **Bebilderte Schritt-für-Schritt-Anleitung:** [docs/INSTALLATION-LINUX.md](docs/INSTALLATION-LINUX.md) (auch für Bazzite, Silverblue und andere unveränderliche Systeme)
- Debian/Ubuntu/Mint: `sudo apt install ./neobinz_<Version>_amd64.deb` (installiert nach `/opt/neobinz`, zieht par2 und 7-Zip als Empfehlung mit)
- andere Distributionen: `tar xzf neobinz-<Version>-linux-x64.tar.gz && ./neobinz-<Version>-linux-x64/install.sh` (ohne root nach `~/.local`; par2/7-Zip über die Paketverwaltung, `rpm-ostree` oder Homebrew installieren – das Skript nennt den passenden Befehl). Chrome, Chromium, Edge und Brave werden auch als Flatpak für das App-Fenster erkannt.

**Pakete selbst bauen (Rust):** Windows: `powershell -ExecutionPolicy Bypass -File build\build-windows-rust.ps1` → `dist\NeoBinz-Setup-<Version>.exe`. Linux (auch in WSL): `sh build/linux/build-linux-rust.sh` → `.deb` und `.tar.gz` in `dist/`. Beide bauen über die Rust-Werkzeugkette in WSL (`rust/tools/cargo.sh`, `cargo-win.sh`; Linker zig, glibc ≥ 2.28).
**Node-Ausgabe:** `build\build-windows.ps1` → `dist\NeoBinz-Node-Setup-<Version>.exe` bzw. `build/linux/build-linux.sh --download` → `neobinz-node_<Version>_amd64.deb` und `neobinz-node-<Version>-linux-x64.tar.gz` (mit mitgelieferter Node-Laufzeit). Die Node-Pakete erscheinen als eigenes Release (Tag `v<Version>-node`) und ersetzen bei der Installation ebenfalls eine vorhandene NeoBinz-Installation.

## Voraussetzungen

| | Windows | Linux (Debian/Ubuntu) |
|---|---|---|
| Node.js ≥ 22.18 | <https://nodejs.org> (LTS) | `sudo apt install nodejs` bzw. NodeSource |
| par2 (Reparatur) | liegt bei: `tools/par2/par2.exe` (par2cmdline-turbo) | `sudo apt install par2` (besser: par2cmdline-turbo) |
| 7-Zip (Entpacken) | <https://7-zip.org> installieren | `sudo apt install 7zip` (oder `p7zip-full`) |
| unrar (optional) | nicht nötig, 7-Zip kann RAR | `sudo apt install unrar` |

NeoBinz hat **keine npm-Abhängigkeiten** – kein `npm install` nötig.

## Starten

**Windows:** Doppelklick auf `bin\neobinz-open.vbs` (ohne Konsolenfenster) oder `bin\neobinz.cmd`.
**Linux:** `bin/neobinz.sh`

Es öffnet sich ein App-Fenster (Edge/Chrome/Chromium im App-Modus, sonst der Standardbrowser).
Die Oberfläche läuft unter <http://127.0.0.1:6790>.

```
neobinz [datei.nzb ...]       NZBs hinzufügen (an laufende Instanz)
neobinz --no-window           ohne Fenster starten (z.B. Linux-Server, dann per Browser bedienen)
neobinz --register            .nzb-Dateien mit NeoBinz verknüpfen
neobinz --data <ordner>       anderer Datenordner
neobinz --port <port>         anderer Port
```

Erster Start: **Einstellungen → Server → Server hinzufügen**, Zugangsdaten des Usenet-Providers eintragen,
„Verbindung testen“, Speichern. Danach NZB ins Fenster ziehen – fertig.

## .nzb-Dateien per Doppelklick öffnen

Einstellungen → Integration → „.nzb-Dateien mit NeoBinz öffnen“ (oder `neobinz --register`).
- Windows: Registrierung unter `HKCU\Software\Classes` (ohne Adminrechte). Hat Windows schon ein anderes
  Standardprogramm gespeichert: Rechtsklick auf eine .nzb → „Öffnen mit“ → NeoBinz → „Immer“.
- Linux: `~/.local/share/applications/neobinz.desktop` + `xdg-mime`.

## NZB-Monkey (nzblnk:-Links)

[nzb-monkey-go](https://github.com/Tensai75/nzb-monkey-go) löst `nzblnk:`-Links auf (sucht die NZB bei
NZBIndex, NZBKing, Binsearch …) und schickt sie an NeoBinz. NeoBinz spricht dafür die SABnzbd-API.

**Windows-Installer:** nzb-monkey-go (MIT-Lizenz) ist enthalten und fertig eingerichtet. Der Installer verknüpft
`nzblnk:`-Links mit NeoBinz; ein Klick startet NeoBinz bei Bedarf im Hintergrund und übergibt den Link an den
mitgelieferten NZB-Monkey, der die NZB samt Passwort direkt in die Warteschlange schickt. Port und API-Key hält NeoBinz
selbst aktuell. Ein vorher installierter NZB-Monkey bleibt unangetastet; seine `nzblnk:`-Verknüpfung wird beim
Deinstallieren von NeoBinz wiederhergestellt.

**Linux / ohne Installer:**

1. nzb-monkey-go herunterladen und einmal starten (legt `config.txt` an), dann `nzb-monkey-go --register`.
2. In NeoBinz: Einstellungen → Integration → **„NZB-Monkey automatisch einrichten“**.
   Das setzt in der NZB-Monkey-Konfiguration `target = "SABNZBD"` und Host/Port/API-Key (Backup als `.bak`).
3. Ab jetzt: Klick auf einen `nzblnk:`-Link → NZB-Monkey sucht die NZB → sie erscheint sofort in NeoBinz,
   inkl. Passwort.

Manuell: in der NZB-Monkey-Konfiguration unter `[SABNZBD]` `host = "127.0.0.1"`, `port = 6790`,
`nzbkey = "<API-Key aus NeoBinz-Einstellungen>"`, `compression = "none"`.

## Suche über Indexer (Newznab, REST-API)

Im Tab **Suche** lässt sich direkt in NeoBinz nach Releases suchen; **Laden** holt die NZB und legt den Download an (⏸ = pausiert hinzufügen).

1. **Einstellungen → Indexer → „+ Indexer hinzufügen“**
2. Name, Adresse und API-Schlüssel aus dem Profil beim Indexer eintragen, **Verbindung testen**, **Speichern**.

Unter **Art** ist *Newznab* voreingestellt, die Schnittstelle, die auch Radarr/Sonarr nutzen. Für Indexer mit eigener REST-API (`…/api/v1`) dort *REST-API (v1)* wählen; der Test zeigt dann auch die Tageslimits. Bei mehreren Indexern wird in allen gleichzeitig gesucht. Der API-Schlüssel wird nur an den eingetragenen Indexer geschickt – nicht an Weiterleitungsziele und nicht an die Oberfläche.

## Speicherplatz

Vor dem Start prüft NeoBinz, ob der Download samt Entpacken auf die Platte passt (Download- und Zielordner werden getrennt betrachtet, wenn sie auf verschiedenen Laufwerken liegen). Passt er nicht, wartet der Job mit einem Hinweis und startet von selbst, sobald genug frei ist – oder sofort mit **Trotzdem laden**. Unter „Mindestens freier Speicher“ (Standard 1 GB) pausiert NeoBinz alle Downloads.

## KI-Zugriff (MCP)

NeoBinz bringt eine MCP-Schnittstelle (Model Context Protocol) mit. Damit kann ein KI-Assistent wie
Claude NeoBinz bedienen: „Such mal nach …“ sucht über die eingerichteten Indexer, „Lade Nummer 2“
legt den Treffer in die Warteschlange, außerdem Status, Verlauf, Protokoll, Pausieren, Reihenfolge,
Geschwindigkeitslimit. Der Assistent sieht keine Passwörter oder API-Schlüssel.

Den fertigen Einrichtungsbefehl zeigt *Einstellungen → Integration → KI-Zugriff* (mit Kopieren-Knopf):

- Claude Code (Rust-Ausgabe): `claude mcp add --scope user neobinz -- "<Programmordner>\NeoBinz.exe" --mcp`
- Claude Desktop und andere Clients: `{"mcpServers":{"neobinz":{"command":"…/NeoBinz.exe","args":["--mcp"]}}}`
- Node-Ausgabe: `<node> <Programmordner>/app/src/main.ts --mcp`

Läuft NeoBinz gerade nicht, startet die Schnittstelle es im Hintergrund (ohne Fenster).

## Daten & Ordner

- Einstellungen/Warteschlange: Windows `%APPDATA%\NeoBinz`, Linux `~/.config/neobinz`
  (atomar gespeichert, mit `.bak`-Sicherung).
- Downloads: standardmäßig `~/Downloads/NeoBinz/unfertig` und `…/fertig` (änderbar).
- Überwachter Ordner (optional): dort abgelegte NZBs werden automatisch hinzugefügt.

## Abgebrochene Downloads fortsetzen

- Der Fortschritt wird pro Artikel gespeichert (alle 3 s und beim Beenden). Nach einem Neustart,
  Absturz oder Stromausfall lädt NeoBinz nur die noch fehlenden Artikel.
- Wird eine NZB erneut hinzugefügt und im Download-Ordner liegt schon ein Ordner gleichen Namens
  (z. B. von einem gelöschten oder fehlgeschlagenen Versuch), prüft NeoBinz die vorhandenen Dateien
  gegen die MD5-Prüfsummen aus den par2-Dateien. Exakt passende Dateien werden übernommen, nur
  beschädigte oder fehlende werden neu geladen. Ohne par2-Daten wird nichts ungeprüft übernommen.
  Pro Datei wird dafür nur der erste Artikel geladen; der Fortschritt steht am Job („Prüfe vorhandene
  Dateien … 12 von 181“). Sind alle Dateien so bestätigt, entfällt die zweite par2-Prüfung.

## Sicherheit

- Oberfläche/API nur auf `127.0.0.1`; Schutz gegen CSRF (Header `X-NeoBinz`) und DNS-Rebinding (Host-Prüfung).
- SABnzbd-API nur mit API-Key.
- Dateinamen aus NZB/yEnc/par2/Archiven werden bereinigt (kein `..`, keine Pfade); nach dem Entpacken
  werden Einträge außerhalb des Zielordners und Symlinks entfernt.
- Externe Programme werden ohne Shell gestartet.

## Entwicklung

```
node --test "tests/*.test.ts"     # Node-Ausgabe, inkl. End-to-End mit Mock-Usenet-Server
wsl -e bash rust/tools/cargo.sh dev test --workspace       # Rust, Linux
wsl -e bash rust/tools/cargo-win.sh dev test --workspace   # Rust, als Windows-Programme
$env:NEOBINZ_BIN="…\neobinz.exe"; node --test tests/rust-binary.test.ts   # Black-Box-Test des Rust-Programms
node tests/ui-mock-server.ts      # Oberfläche mit Beispieldaten auf Port 6799
```

Architektur und Modulverträge: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## Lizenz

[MIT](LICENSE). Mitgelieferte Programme (par2, 7-Zip, NZB-Monkey, Node.js) und verwendete Bibliotheken haben eigene Lizenzen:
[THIRD-PARTY-LICENSES.md](THIRD-PARTY-LICENSES.md).
