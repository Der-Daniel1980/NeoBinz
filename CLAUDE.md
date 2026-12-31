# NeoBinz – Hinweise für Claude

NeoBinz ist ein Usenet-NZB-Downloader, inspiriert von Alt.Binz: NZB laden, par2 prüfen/reparieren, entpacken,
Indexer-Suche (Newznab, REST-API), Suche zu `nzblnk:`-Links (aus nzb-monkey-go übertragen), SABnzbd-kompatible API, MCP-Zugang für KI.
Oberfläche (`ui/`) ist eine Web-App im Edge/Chrome-App-Fenster (Port 6790), auf Deutsch (Englisch über `ui/i18n.js`).
Einrichtung auf einem neuen Rechner: [docs/ENTWICKLUNG.md](docs/ENTWICKLUNG.md).

## Aufbau
- **Rust** (`rust/`, Cargo-Workspace mit Crates `nb-*` und App `neobinz`): eine einzige Programmdatei, `ui/` per include_dir eingebettet.
  Aufbau, Regeln und HTTP-API: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).
- **Tests:** Rust-Tests in den Crates; `tests/*.test.ts` prüfen das fertige Programm von außen (Node ≥ 22.18, ohne npm-Pakete).
  Jede Funktion und jeder behobene Fehler bekommt einen Test.
- Die Node-Ausgabe (`src/`) wurde nach 0.7.5 eingestellt; letzter Stand im Tag `v0.7.5-node`. Der Umstieg muss weiter
  klappen: `Setup.cs` entfernt die alten Ordner `app` und `runtime`, das `.deb` heißt bei beiden `neobinz`.
- Datenordner (Windows `%APPDATA%\NeoBinz`, Linux `~/.config/neobinz` bzw. `$XDG_CONFIG_HOME`):
  `config.json`, `queue.json`, `history.json`, `neobinz.log`, `fenster/` (Browserprofil des App-Fensters).

## Version und Releases
- Version steht **nur** in `rust/Cargo.toml` (Workspace); Skripte und Tests lesen sie dort. Ablauf: README, „Release veröffentlichen“.
  Patch für Fehlerbehebungen, Minor für Funktionen. Jede veröffentlichte Änderung bekommt eine neue Version.
- Pro Version ein GitHub-Release im **öffentlichen** Repo `Der-Daniel1980/NeoBinz`, Tag `vX.Y.Z` („Latest“), Text auf Deutsch, mit
  `NeoBinz-Setup-X.Y.Z.exe`, `neobinz_X.Y.Z_amd64.deb`, `neobinz-X.Y.Z-linux-x64.tar.gz` und `SHA256SUMS` (alles aus `build\build-release.ps1`). Alte Releases `v…-node` bleiben online.
- Der Updater (`rust/app/src/updater.rs`) holt das „Latest“-Release: Tag und Dateinamen nie ändern, `SHA256SUMS` nie weglassen.
  Eine andere Update-Adresse gibt es nur in Testbauten (Cargo-Feature `update-test`); die Buildskripte prüfen das.
- Commits mit der GitHub-noreply-Adresse des Repo-Besitzers (im Repo als `user.email` gesetzt), nie mit einer privaten Adresse.

## Befehle
| Zweck | Befehl |
|---|---|
| Tests ohne Programm (Oberfläche, Skripte, Lizenzen, Version) | `node --test "tests/*.test.ts"` |
| Rust-Tests (Linux) | `rust/tools/cargo.sh dev test --workspace` |
| Rust-Lint | `rust/tools/cargo.sh dev clippy --workspace --all-targets` |
| Rust für Windows bauen / testen | `rust/tools/cargo-win.sh dev build …` / `… test …` (Tests: WSL oder wine) |
| Black-Box-Test eines fertigen Programms | `NEOBINZ_BIN=<Pfad zu neobinz(.exe)> node --test tests/rust-binary.test.ts tests/nzblnk.test.ts` |
| Release komplett (Windows, Linux, SHA256SUMS) | `build\build-release.ps1` |
| Updater gegen Testserver | Testbauten nach Kopf von `tests/update.test.ts`, dann `NEOBINZ_UPDATE_DIR=dist/test-update node --test tests/update.test.ts` |
| Linux-Pakete | `sh build/linux/build-linux-rust.sh` |
| Windows-Installer (nur unter Windows) | `build\build-windows-rust.ps1` |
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
- PowerShell 5.1 braucht für `.ps1` mit Umlauten ein UTF-8-BOM. `.gitattributes` erzwingt LF außer für `.ps1`.
- `/mnt/c` in WSL hat keine Unix-Rechte: Pakete werden in einem `mktemp`-Ordner zusammengestellt.
- Das App-Fenster nutzt ein eigenes Browserprofil (`fenster/`). Edge lädt dort sonst Hunderte MB Komponenten;
  deshalb `--disable-component-update`, `--disable-background-networking` und Aufräumen vor dem Start
  (`rust/app/src/platform.rs`).
- Einzelinstanz über `neobinz.lock` (PID) im Datenordner plus `/api/ping`; ein zweiter Start übergibt die NZB
  und holt das Fenster nach vorne. `POST /api/shutdown` beendet sauber (der Installer nutzt das);
  nur mit `?update=1` (Knopf „Beenden“) wird danach ein geladenes Update eingespielt.
- MCP: `neobinz --mcp` spricht stdio-MCP und nutzt die laufende Instanz.
