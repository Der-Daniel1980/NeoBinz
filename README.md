# NeoBinz

Moderner, einfacher Usenet-NZB-Downloader für **Windows und Linux**, inspiriert von Alt.Binz.

- NZB ins Fenster ziehen → NeoBinz lädt, prüft, repariert (par2) und entpackt (RAR/7z/ZIP) automatisch.
- Verschleierte (obfuskierte) Veröffentlichungen werden über par2 korrekt umbenannt.
- Reparaturdaten (par2-Volumes) werden **nur geladen, wenn wirklich Artikel fehlen** – spart Bandbreite.
- Backup-Server: fehlende Artikel werden automatisch beim nächsten Server versucht.
- **Mehrkern-Nutzung:** yEnc-Dekodierung parallel auf mehreren Kernen, par2 mit allen Kernen (`-t`) und
  mehreren Dateien parallel (`-T`), 7-Zip mit `-mmt`. Nachbearbeitung läuft parallel zum nächsten Download.
- Passwort aus NZB (`<meta type="password">`) oder aus dem Dateinamen (`Name{{passwort}}.nzb`).
- Moderne TLS-Verbindung (rustls).
- **NZB-Links (`nzblnk:`)** direkt im Programm: NeoBinz sucht die passende NZB selbst, ein extra NZB-Monkey ist nicht nötig.
- SABnzbd-kompatible Schnittstelle für andere Programme.
- **Automatische Updates** über die GitHub-Releases, geprüft und mit Rückweg zur alten Version ([mehr](#updates)).
- **Helles und dunkles Design:** wie das System oder fest gewählt – Knopf oben rechts oder *Einstellungen → Oberfläche*.

NeoBinz ist ein **Rust-Programm**: eine einzige ausführbare Datei, schneller Start, wenig Speicher.

## Umstieg von der Node-Ausgabe

Bis Version 0.7.5 gab es zusätzlich eine Node-Ausgabe (Releases mit „-node“ im Namen). Sie wird nicht mehr
weiterentwickelt; die alten Releases bleiben online. Zum Umstieg einfach das aktuelle Paket installieren:

- **Windows:** `NeoBinz-Setup-<Version>.exe` ersetzt die Node-Ausgabe.
- **Linux:** `.deb` bzw. `install.sh` ebenso, je nachdem, womit die Node-Ausgabe installiert wurde.
- Einstellungen, Warteschlange, Verlauf und Statistik liegen im selben Ordner und werden übernommen.
- Nur wer den KI-Zugriff (MCP) eingerichtet hat, muss ihn einmal neu eintragen: Der Befehl startet jetzt NeoBinz selbst
  statt `node`, siehe [KI-Zugriff](#ki-zugriff-mcp).

## Installation

**Windows:** `NeoBinz-Setup-<Version>.exe` starten → „Installieren“. Keine Administratorrechte nötig; par2 (mehrkernfähig) und 7-Zip sind enthalten. Eine vorhandene Installation wird ersetzt, Einstellungen und Warteschlange bleiben. Der Installer legt Startmenü-/Desktop-Verknüpfung an und verknüpft auf Wunsch `.nzb`-Dateien und `nzblnk:`-Links mit NeoBinz. Deinstallieren über *Einstellungen → Apps → NeoBinz* (Einstellungen und Downloads bleiben auf Wunsch erhalten).
Beim ersten Start übernimmt NeoBinz vorhandene **Alt.Binz-Einstellungen** (Ordner, Nachbearbeitung, Server – ohne Passwörter). Die Passwörter trägst du unter *Einstellungen → Server* selbst ein.
Der Reiter *Statistik* zeigt die geladene Datenmenge insgesamt und je Monat (gespeichert in `stats.json` im Datenordner; bleibt bei Updates erhalten).

Unter *Einstellungen → Sichern & Übertragen* lassen sich die Einstellungen als Datei exportieren und auf einem anderen Rechner (auch Linux ↔ Windows) importieren – wahlweise mit Passwörtern und mit Passwort verschlüsselt.

**Linux (x86_64):**
- 📖 **Bebilderte Schritt-für-Schritt-Anleitung:** [docs/INSTALLATION-LINUX.md](docs/INSTALLATION-LINUX.md) (auch für Bazzite, Silverblue und andere unveränderliche Systeme)
- Debian/Ubuntu/Mint: `sudo apt install ./neobinz_<Version>_amd64.deb` (installiert nach `/opt/neobinz`, zieht par2 und 7-Zip als Empfehlung mit)
- andere Distributionen: `tar xzf neobinz-<Version>-linux-x64.tar.gz && ./neobinz-<Version>-linux-x64/install.sh` (ohne root nach `~/.local`; par2/7-Zip über die Paketverwaltung, `rpm-ostree` oder Homebrew installieren – das Skript nennt den passenden Befehl). Chrome, Chromium, Edge und Brave werden auch als Flatpak für das App-Fenster erkannt.

**Pakete selbst bauen:** Windows: `powershell -ExecutionPolicy Bypass -File build\build-windows-rust.ps1` → `dist\NeoBinz-Setup-<Version>.exe`. Linux (auch in WSL): `sh build/linux/build-linux-rust.sh` → `.deb` und `.tar.gz` in `dist/`. Beide bauen über die Rust-Werkzeugkette in WSL (`rust/tools/cargo.sh`, `cargo-win.sh`; Linker zig, glibc ≥ 2.28).

## Updates

NeoBinz fragt kurz nach dem Start und danach höchstens einmal täglich bei GitHub nach einer neuen Version. Übertragen
werden dabei nur Programmname und Versionsnummer.

- Eine neue Version wird im Hintergrund geladen und gegen `SHA256SUMS` aus demselben Release geprüft. Eingespielt wird sie
  erst beim **Beenden** oder beim **nächsten Start** – oder sofort mit **Jetzt aktualisieren**, sobald kein Download läuft.
- Einstellungen, Warteschlange, Verlauf und Downloads bleiben unverändert.
- Die alte Version bleibt im Ordner `update/alt` des Programmordners liegen. Startet die neue nicht, kehrt NeoBinz von selbst
  zurück und versucht diese Version nicht noch einmal.
- Abschalten: *Einstellungen → Updates → Automatisch aktualisieren*. „Jetzt suchen“ geht weiterhin.
- Selbst aktualisieren sich die Installation mit dem **Windows-Setup** und die mit `install.sh` aus dem **tar.gz**. Beim
  **.deb** (oder wenn der Programmordner nicht beschreibbar ist) weist NeoBinz nur auf die neue Version hin.
- Ein als KI-Zugriff laufendes `neobinz --mcp` nutzt die neue Version erst, wenn das KI-Programm es neu startet.
- Versionen vor 0.10.0 haben noch keinen Updater: einmal von Hand aktualisieren.

## Voraussetzungen

| | Windows | Linux (Debian/Ubuntu) |
|---|---|---|
| par2 (Reparatur) | im Installer enthalten (par2cmdline-turbo) | `sudo apt install par2` (besser: par2cmdline-turbo) |
| 7-Zip (Entpacken) | im Installer enthalten | `sudo apt install 7zip` (oder `p7zip-full`) |
| unrar (optional) | nicht nötig, 7-Zip kann RAR | `sudo apt install unrar` |

## Starten

**Windows:** Startmenü → NeoBinz. **Linux:** Anwendungsmenü → NeoBinz oder im Terminal `neobinz`.

Es öffnet sich ein App-Fenster (Edge/Chrome/Chromium im App-Modus, sonst der Standardbrowser).
Die Oberfläche läuft unter <http://127.0.0.1:6790>.

```
neobinz [datei.nzb ...]       NZBs hinzufügen (an laufende Instanz)
neobinz --no-window           ohne Fenster starten (z.B. Linux-Server, dann per Browser bedienen)
neobinz --nzblnk <link>       NZB zu einem nzblnk:-Link suchen und laden
neobinz --register            .nzb-Dateien und nzblnk:-Links mit NeoBinz verknüpfen
neobinz --data <ordner>       anderer Datenordner
neobinz --port <port>         anderer Port
```

Erster Start: **Einstellungen → Server → Server hinzufügen**, Zugangsdaten des Usenet-Providers eintragen,
„Verbindung testen“, Speichern. Danach NZB ins Fenster ziehen – fertig.

## .nzb-Dateien per Doppelklick öffnen

Einstellungen → Integration → „.nzb-Dateien und nzblnk:-Links mit NeoBinz öffnen“ (oder `neobinz --register`).
- Windows: Registrierung unter `HKCU\Software\Classes` (ohne Adminrechte). Hat Windows schon ein anderes
  Standardprogramm gespeichert: Rechtsklick auf eine .nzb → „Öffnen mit“ → NeoBinz → „Immer“.
- Linux: `~/.local/share/applications/neobinz.desktop` + `xdg-mime`.

## NZB-Links (nzblnk:)

Ein Klick auf einen `nzblnk:`-Link öffnet NeoBinz und startet die Suche. Von Hand geht es über
**Link hinzufügen**. NeoBinz fragt der Reihe nach, bis eine vollständige NZB gefunden ist:

1. **NZBIndex**, **NZBKing** und **Binsearch**
2. **Direktsuche** auf dem eigenen Usenet-Server: Sie liest die Artikelübersichten der im Link genannten Gruppe rund um
   das Upload-Datum und baut die NZB selbst zusammen. Der Link muss dafür Gruppe und Datum enthalten.

Gefundene NZBs landen mit Titel und Passwort aus dem Link in der Warteschlange. Ist nichts vollständig, nimmt NeoBinz
das beste Ergebnis mit höchstens einer fehlenden Datei und 1 % fehlenden Segmenten; sonst steht der Grund im Fenster.

- Jede Quelle lässt sich unter *Einstellungen → NZB-Links* abschalten.
- Die Suchseiten erfahren den Suchbegriff und die eigene IP-Adresse.
- Die Direktsuche nutzt nur Hauptserver, keine Backup-Server. Sie kann einige Minuten dauern und viele MB kosten. Solange
  sie läuft, leiht sie sich Verbindungen von laufenden Downloads (höchstens die Hälfte).
- Verknüpfen: Der Windows-Installer und die Linux-Pakete erledigen das; sonst *Einstellungen → Integration* oder
  `neobinz --register`. War unter Windows vorher ein anderes Programm (z. B. NZB Monkey) mit den Links verknüpft, stellt
  die Deinstallation von NeoBinz das wieder her.

Die Suche ist aus [nzb-monkey-go](https://github.com/Tensai75/nzb-monkey-go) (MIT-Lizenz) nach Rust übertragen. Nicht
übernommen sind Easynews und die Übergabe an andere Downloader. Wer lieber den eigenen NZB Monkey benutzt, trägt dort
als Ziel `SABNZBD` und die Angaben aus *Einstellungen → Integration → Andere Programme anbinden* ein.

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

- Claude Code: `claude mcp add --scope user neobinz -- "<Programmordner>\NeoBinz.exe" --mcp`
- Claude Desktop und andere Clients: `{"mcpServers":{"neobinz":{"command":"…/NeoBinz.exe","args":["--mcp"]}}}`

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
wsl -e bash rust/tools/cargo.sh dev test --workspace       # Rust-Tests, Linux
wsl -e bash rust/tools/cargo-win.sh dev test --workspace   # Rust-Tests, als Windows-Programme
$env:NEOBINZ_BIN="…\NeoBinz.exe"; node --test "tests/*.test.ts"   # fertiges Programm gegen Mock-Server prüfen
node tests/ui-mock-server.ts                               # Oberfläche mit Beispieldaten auf Port 6799
```

Node.js (ab 22.18) wird nur für die Tests in `tests/` gebraucht, nicht für NeoBinz selbst.
Einrichtung eines Entwicklungsrechners: [docs/ENTWICKLUNG.md](docs/ENTWICKLUNG.md).

Architektur und HTTP-API: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

### Release veröffentlichen

Der eingebaute Updater verlässt sich auf Tag, Dateinamen und `SHA256SUMS` – alles genau so lassen.

1. Version **nur** in `rust/Cargo.toml` erhöhen (`X.Y.Z`), danach `rust/tools/cargo.sh dev check` (aktualisiert `Cargo.lock`).
2. Unter Windows `powershell -ExecutionPolicy Bypass -File build\build-release.ps1`. Danach liegen in `dist\`:
   `NeoBinz-Setup-X.Y.Z.exe`, `neobinz_X.Y.Z_amd64.deb`, `neobinz-X.Y.Z-linux-x64.tar.gz` und `SHA256SUMS`.
3. Alle Tests laufen lassen, auch `tests/update.test.ts` (Testbauten: siehe Kopf der Datei).
4. Commit, Tag `vX.Y.Z`, beides hochladen und das Release mit allen vier Dateien anlegen:
   `gh release create vX.Y.Z --verify-tag --title "NeoBinz X.Y.Z" --notes-file <Text> <die vier Dateien aus dist>`
   Alle Dateien gleich beim Anlegen mitgeben: Sobald das Release „Latest“ ist, holen es die installierten Programme.
   Unfertiges als Entwurf oder Vorabversion anlegen – beides ignoriert der Updater.
5. Dateien eines veröffentlichten Releases nicht austauschen, sondern eine neue Version veröffentlichen.

## Lizenz

[MIT](LICENSE). Mitgelieferte Programme (par2, 7-Zip), übertragener Quelltext (nzb-monkey-go) und verwendete Bibliotheken haben eigene Lizenzen:
[THIRD-PARTY-LICENSES.md](THIRD-PARTY-LICENSES.md).
