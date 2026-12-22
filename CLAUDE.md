# NeoBinz – Hinweise für Claude

NeoBinz ist ein Usenet-NZB-Downloader, inspiriert von Alt.Binz: NZB laden, par2 prüfen/reparieren, entpacken,
Indexer-Suche (Newznab, REST-API), NZB-Monkey über die SABnzbd-kompatible API, MCP-Zugang für KI.
Oberfläche (`ui/`) ist eine Web-App im Edge/Chrome-App-Fenster (Port 6790), auf Deutsch (Englisch über `ui/i18n.js`).
Einrichtung auf einem neuen Rechner: [docs/ENTWICKLUNG.md](docs/ENTWICKLUNG.md).

## Zwei Ausgaben, eine Oberfläche
- **Rust** (`rust/`, Cargo-Workspace mit Crates `nb-*` und App `neobinz`) – die Hauptausgabe, eine einzige Programmdatei.
- **Node** (`src/`, Node ≥ 22.18 mit Type-Stripping, keine npm-Abhängigkeiten) – Referenz und Alternative.
  Das Node-Verhalten und die Node-Tests sind die Spezifikation für Rust (`rust/PORTING.md`).
- **Jede Funktion kommt in beide Ausgaben**, mit Tests in beiden. `ui/` ist gemeinsam (Rust bettet es per include_dir ein).
- Gleiche HTTP-API, gleicher Datenordner (Windows `%APPDATA%\NeoBinz`, Linux `~/.config/neobinz` bzw. `$XDG_CONFIG_HOME`):
  `config.json`, `queue.json`, `history.json`, `neobinz.log`, `fenster/` (Browserprofil des App-Fensters).

## Version und Releases
- Version steht in `package.json` **und** `rust/Cargo.toml` (Workspace) – beide gleich, die Buildskripte prüfen das.
  Patch für Fehlerbehebungen, Minor für Funktionen. Jede veröffentlichte Änderung bekommt eine neue Version.
- Pro Version zwei GitHub-Releases im **öffentlichen** Repo `Der-Daniel1980/NeoBinz`:
  - Tag `vX.Y.Z` = Rust (als „Latest“): `NeoBinz-Setup-X.Y.Z.exe`, `neobinz_X.Y.Z_amd64.deb`, `neobinz-X.Y.Z-linux-x64.tar.gz`
  - Tag `vX.Y.Z-node` = Node (`--latest=false`): `NeoBinz-Node-Setup-…`, `neobinz-node_…deb`, `neobinz-node-…tar.gz`
  - Release-Texte auf Deutsch, die beiden Releases verweisen aufeinander.
- Commits mit der GitHub-noreply-Adresse des Repo-Besitzers (im Repo als `user.email` gesetzt), nie mit einer privaten Adresse.

## Befehle
| Zweck | Befehl |
|---|---|
| Node-Tests | `node --test "tests/*.test.ts"` |
| Rust-Tests (Linux) | `rust/tools/cargo.sh dev test --workspace` |
| Rust-Lint | `rust/tools/cargo.sh dev clippy --workspace --all-targets` |
| Rust für Windows bauen / testen | `rust/tools/cargo-win.sh dev build …` / `… test …` (Tests: WSL oder wine) |
| Black-Box-Test eines fertigen Programms | `NEOBINZ_BIN=<Pfad zu neobinz(.exe)> node --test tests/rust-binary.test.ts` |
| Linux-Pakete Rust / Node | `sh build/linux/build-linux-rust.sh` / `sh build/linux/build-linux.sh --download` |
| Windows-Installer Rust / Node (nur unter Windows) | `build\build-windows-rust.ps1` / `build\build-windows.ps1` |
| UI-Attrappe ohne Server | `node tests/ui-mock-server.ts` (Port 6799) |

`cargo.sh`/`cargo-win.sh` nehmen als erstes Argument einen Namen für den Build-Ordner (`~/nbt-<NAME>`), damit
parallele Builds sich nicht blockieren. Unter Windows laufen sie in WSL: `wsl -e bash <WSL-Pfad>/rust/tools/cargo.sh …`
(aus Git Bash mit `MSYS_NO_PATHCONV=1`). Die Release-Builds nutzen den Namen `rel`.

## Regeln
- **Lizenzen:** Nach jeder Änderung an `rust/Cargo.lock` (neue oder andere Crates) `python3 rust/tools/licenses.py` in Linux/WSL
  ausführen; die Texte kommen in alle Pakete (Ordner `licenses`). `tests/lizenzen.test.ts` meldet veraltete Listen.
- **Das Repo ist öffentlich:** Keine Namen, privaten Adressen, Zugangsdaten oder Screenshots mit echten Daten einchecken –
  auch nicht in Commit-Texten und Releases. Was einmal hochgeladen ist, bleibt im Verlauf sichtbar.
- **Geheimnisse:** Niemals echte Usenet-Passwörter, Indexer-API-Schlüssel oder Logins eintragen, ausgeben oder in
  Tests verwenden. Nur prüfen, ob sie vorhanden sind (Länge), nie den Wert. Die API maskiert sie (`********`).
  Tests sprechen nie echte Server oder Indexer an (Mock-NNTP, Mock-Indexer).
- **Daten des Nutzers:** Keine Downloads starten, keine NZBs importieren und nichts löschen ohne Rückfrage.
  Lieber Papierkorb als endgültig löschen. Ordner, die nicht nach NeoBinz-Muster `<Name>.<12 Hex>` heißen
  (z. B. alte Alt.Binz-Ordner im Download-Ordner), nie rekursiv löschen.
- **Updates** des installierten NeoBinz dürfen ohne Rückfrage installiert werden (Freigabe des Nutzers);
  danach sagen, dass NeoBinz neu gestartet wurde. Windows: `NeoBinz-Setup-X.Y.Z.exe /S`.
- Code von günstigeren Modellen (Sonnet o. ä.) danach von einem stärkeren Modell auf Fehler prüfen lassen.
- Nur Prozesse beenden, die man selbst gestartet hat.
- Release-Profil ist `panic = "abort"`: jede Panik beendet das Programm. Beim Zerschneiden von Strings auf
  Zeichengrenzen achten (Byte-Indizes nur bei ASCII-Prüfung), keine `unwrap()` auf Nutzereingaben.

## Stolperfallen
- **Claude-Desktop-App unter Windows:** Prozesse aus deren Bash/PowerShell sehen eine *private Kopie* von
  `%APPDATA%` und `HKCU` (unter `%LOCALAPPDATA%\Packages\Claude_…\LocalCache\`). Installieren, Starten und Prüfen
  des echten NeoBinz daher über ein echtes Terminal (z. B. `run_in_terminal` mit einem .ps1-Skript); HTTP auf
  `127.0.0.1:6790` ist davon nicht betroffen.
- **Windows-Installer nur unter Windows bauen** (`csc.exe`), nie mit Mono: Die Setups von 0.7.2 und 0.7.3 liefen unter Wine, stürzten
  auf echtem Windows aber sofort ab (`String.Trim(char)` fehlt im .NET Framework). Vor jedem Release muss
  `build\windows\check-setup.ps1 <Setup.exe>` fehlerfrei sein (die Buildskripte rufen es auf).
- PowerShell 5.1 braucht für `.ps1` mit Umlauten ein UTF-8-BOM. `.gitattributes` erzwingt LF außer für `.ps1/.cmd/.vbs`.
- `/mnt/c` in WSL hat keine Unix-Rechte: Pakete werden in einem `mktemp`-Ordner zusammengestellt.
- Das App-Fenster nutzt ein eigenes Browserprofil (`fenster/`). Edge lädt dort sonst Hunderte MB Komponenten;
  deshalb `--disable-component-update`, `--disable-background-networking` und Aufräumen vor dem Start
  (`rust/app/src/platform.rs`, `src/window.ts`).
- Einzelinstanz über `neobinz.lock` (PID) im Datenordner plus `/api/ping`; ein zweiter Start übergibt die NZB
  und holt das Fenster nach vorne. `POST /api/shutdown` beendet sauber (der Installer nutzt das).
- MCP: `neobinz --mcp` (Rust) bzw. `node src/main.ts --mcp` spricht stdio-MCP und nutzt die laufende Instanz.
