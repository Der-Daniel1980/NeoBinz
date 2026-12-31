# NeoBinz – Architektur

NeoBinz ist ein Usenet-NZB-Downloader (inspiriert von Alt.Binz) für Windows und Linux: ein Rust-Programm mit
eingebetteter Weboberfläche, das im App-Fenster von Edge/Chrome läuft.

```
ui/                       Oberfläche (reines HTML/JS/CSS, ohne Build), wird ins Programm eingebettet
rust/
  Cargo.toml              Workspace; gemeinsame Abhängigkeiten unter [workspace.dependencies]
  crates/nb-core          Typen (types.rs), Konfiguration (config.rs), Helfer (util.rs, u. a. sanitize_filename)
  crates/nb-nzb           NZB lesen/schreiben, yEnc
  crates/nb-nntp          NNTP-Client (tokio + rustls): TLS, AUTHINFO, BODY, GROUP, XOVER
  crates/nb-par2          par2-Dateien lesen, verschleierte Dateien per MD5 umbenennen
  crates/nb-post          Nachbearbeitung: Werkzeuge finden, prüfen/reparieren, entpacken, Skript; Speicherplatz-Vorabprüfung
  crates/nb-indexer       Suche: Newznab und REST-API v1 (reqwest)
  crates/nb-nzblnk        nzblnk:-Links: Suchseiten und Direktsuche auf dem Usenet-Server (aus nzb-monkey-go übertragen)
  crates/nb-integration   .nzb-Dateien und nzblnk:-Links verknüpfen, Alt.Binz-Import
  app/                    Programm „neobinz“: engine.rs (Warteschlange, Download, Dateien, überwachter Ordner),
                          server.rs (HTTP, SSE, SABnzbd-API), nzblnk.rs (Suchen zu NZB-Links), mcp.rs, stats.rs, transfer.rs (Export/Import),
                          updater.rs (Updates),
                          platform.rs (Fenster, Einzelinstanz)
tests/                    Tests des fertigen Programms von außen und der Oberfläche (Node.js, nur zum Testen)
build/                    Linux-Pakete und Windows-Installer
```

NeoBinz entstand als Node.js/TypeScript-Programm und wurde ab 0.4.0 nach Rust übertragen. Kommentare wie „Port von
nzb.ts“ beziehen sich auf diese frühere Ausgabe; ihr letzter Stand liegt im Tag `v0.7.5-node`.

## Regeln

- **Keine Panics bei fremden Eingaben** (NZB, yEnc, par2, Serverantworten, Indexer-JSON): kein `unwrap()` auf Daten von
  außen, Längen prüfen. Das Release-Profil ist `panic = "abort"`.
- Dateinamen aus NZB/yEnc/par2/Archiven sind nicht vertrauenswürdig: immer über `nb_core::util::sanitize_filename`.
  Nach dem Entpacken wird geprüft, dass alles im Zielordner liegt.
- Externe Programme ohne Shell starten. Netzwerk und Prozesse mit tokio, Parser und Dekodierer synchron.
- JSON für Oberfläche und Dateien ist camelCase; `config.json`, `queue.json` und `history.json` älterer Versionen (auch der
  Node-Ausgabe) müssen lesbar bleiben.
- Abhängigkeiten stehen im Workspace; keine C-Bibliotheken, die gebaut werden müssen (außer ring über rustls).
- Texte für Menschen (Protokoll, Meldungen) und Doku-Kommentare auf Deutsch. `cargo clippy` sauber halten.

## Überwachter Ordner

Eine neue `x.nzb` wird in `x.nzb.wird-hinzugefuegt` umbenannt (Markierung), als Auftrag gespeichert (Quittung in
`watchPending` in `queue.json`) und danach als `x.nzb.hinzugefuegt[.n]` archiviert.

Einträge in `watch-imported.json` schützen noch vorhandene Markierungen vor einem erneuten Import.
Offene Einträge dürfen nicht nach Anzahl verdrängt werden. NeoBinz schreibt je Durchgang
eine zusammengeführte Liste. Wenn das fehlschlägt, bleiben die betroffenen Quittungen einschließlich
Auftrags-ID in `queue.json` erhalten.

Eine Quittung oder ein Eintrag in `watch-imported.json` verschwindet nur, wenn die Markierung wirklich
weg ist: Die Abfrage scheitert mit „nicht gefunden“ (ENOENT, ENOTDIR) oder der Pfad ist keine reguläre
Datei. Jeder andere Fehler (EACCES, EIO, Netzlaufwerk) heißt „nicht abfragbar“, dann bleibt alles für den
nächsten Versuch (`marker_state`). `.neobinz-import` als Symlink gilt als
nicht abfragbar.

Bleiben nach einem Archivier-Durchgang Quittungen offen und wurde keine erledigt, wächst der Abstand bis
zum nächsten Durchgang: 5 s, 10 s, 20 s, 40 s, höchstens 60 s. Fortschritt oder eine neu aufgetauchte NZB
setzen ihn zurück; neue NZBs werden weiter im 5-s-Takt übernommen. `queue.json` wird in diesem Durchgang
nur gespeichert, wenn sich die Quittungen seit dem letzten Speichern geändert haben, `watch-imported.json`
nur bei neuem Inhalt.

Ist der überwachte Ordner leer oder nicht lesbar (Einhängepunkt ohne Laufwerk), gilt eine fehlende Markierung
ebenfalls als nicht abfragbar: Quittungen und Nachweise bleiben, beim Start und im Betrieb. Liegt genau die
Datei einer Quittung aus dem letzten Lauf wieder als `x.nzb` da, ging nur das Umbenennen verloren
(Stromausfall): Die Quittung bleibt, die Datei wird nur archiviert.

Bevor eine neue `x.nzb` markiert wird, ohne dass am Zielpfad eine Markierung liegt, verschwinden veraltete
Nachweise und Quittungen dieses Pfads (`forget_old_marker`). Sonst gälte die neue Datei nach
einem Absturz als schon übernommen. Liegt beim Start eine Markierung, deren Nachweis nicht mehr passt, gibt
es eine Warnung („frühere Übernahme liegt verändert als …“).

Einmal je Start wird `watch-imported.json` aufgeräumt: Eintrag ohne Markierung entfernen, unveränderte
Markierung als `.hinzugefuegt[.n]` archivieren und danach ihren Eintrag entfernen (erst Ordner-fsync, dann
die Liste schreiben), veränderte oder nicht abfragbare Markierung samt Eintrag liegen lassen. Eine
Markierung mit Eintrag wird beim Start nie erneut übernommen, auch wenn Größe oder mtime abweichen.
Einträge anderer Ordner bleiben unverändert. Eine leere Liste wird als `[]` geschrieben.

Tests: `rust-binary.test.ts` und `watch_073_tests` in `rust/app/src/engine.rs`.

## NZB-Links (nzblnk:)

`nb_nzblnk::find_nzb` fragt die Suchseiten nacheinander und nimmt die erste vollständige NZB; nur wenn nichts Brauchbares
dabei ist, folgt die Direktsuche. Sie bestimmt per GROUP und XOVER-Stichproben (Median der Datumsangaben, binäre Suche)
den Artikelbereich rund um das Upload-Datum und liest ihn mit mehreren Verbindungen.

Die Verbindungen leiht sich die Suche von den Downloads (`Engine::lend_connections`): alle, wenn der Server frei ist, sonst
die Hälfte, höchstens 20. Die betroffenen Download-Arbeiter melden sich ab und warten; beim Drop der `Lease` geht es
weiter. Es läuft immer nur eine Direktsuche.

Die Umgebungsvariable `NEOBINZ_TEST_NZBSITES` lenkt alle Suchseiten auf `<Adresse>/nzbindex`, `/nzbking` und `/binsearch`
um (nur für Tests). Tests: `rust/crates/nb-nzblnk` und `tests/rust-binary.test.ts`.

## Updater

`rust/app/src/updater.rs`; unter Windows tauscht `build/windows/Setup.cs` mit `/S /UPDATE /D=<Ordner>` die Dateien.

- **Quelle:** fest `api.github.com/repos/Der-Daniel1980/NeoBinz/releases/latest`; Paket und `SHA256SUMS` von
  `github.com/…/releases/download/vX.Y.Z/<erwarteter Name>`. Nur HTTPS mit Zertifikatsprüfung, Zeit- und Größengrenzen.
- **Ordner `update`** neben dem Programm: `status.json` (vorgemerkt, Probelauf, übersprungene Versionen), `neu`, `alt`,
  `tausch.txt` (Protokoll des Tauschs), `aktiv.lock`. Jede laufende Instanz hält `aktiv.lock` gemeinsam; einspielen darf
  nur, wer sie allein bekommt. `--mcp` hält keine Sperre: Ein laufendes Programm lässt sich umbenennen.
- **Einspielen** (nach „Beenden“, beim nächsten Start, mit „Jetzt aktualisieren“) erledigt der Prozess der alten Version:
  Prüfsumme noch einmal prüfen → nach `neu` entpacken → tauschen, das Programm als Letztes und in einem Schritt → Probe
  (`--version`, `--update-probe`: ganzer Start mit leerem Datenordner). Danach startet er bei Bedarf die neue Version und
  wartet auf deren Meldung.
- **Rückweg:** Scheitert Probe oder Start, kommen die Dateien aus `alt` zurück und die Version steht in `bad`. Stürzt die neue
  Version erst später beim Start ab, nimmt sie sich beim nächsten Start selbst zurück. Als gestartet gilt sie nach 3 Sekunden.
- **Abbruch:** Beim nächsten Start räumt `recover` nach `tausch.txt` auf. Programme lassen sich in jedem Zwischenstand starten.
- Tests: Rust-Tests im Modul (jeder Zwischenschritt des Tauschs), `tests/update.test.ts` mit fertigen Testbauten.

## HTTP-API (für die UI) – `http://127.0.0.1:6790`

Alle Aufrufe außer `ping` und `events` brauchen den Header `X-NeoBinz: 1`. Alle Antworten JSON. Fehler: HTTP 4xx/5xx mit `{ "error": "Meldung" }`.

| Methode & Pfad | Body | Antwort |
|---|---|---|
| `GET /api/ping` | – | `{ app: "neobinz", version, windows }` (ohne Header) |
| `GET /api/state` | – | `StateView` |
| `GET /api/stats` | – | `{ since, total, months }` |
| `GET /api/events` | – | Server-Sent Events: `event: state` (StateView, ca. 1×/s), `event: log` (LogEntry), `event: nzblnk` (`{ links }`), `event: update` (wie `GET /api/update`) |
| `POST /api/add?name=<datei.nzb>` | NZB-Inhalt roh (`application/x-nzb`) | `{ ids: string[] }` |
| `POST /api/addurl` | `{ url, name? }` | `{ ids }` |
| `GET /api/nzblnk` | – | `{ links }`: laufende und beendete Suchen (`id, title, status, step, percent, sources, message, added`) |
| `POST /api/nzblnk` | `{ link }` | `{ id }`; die Suche läuft im Hintergrund |
| `POST /api/nzblnk/:id/retry` / `DELETE /api/nzblnk/:id` | – | erneut suchen / abbrechen bzw. ausblenden |
| `POST /api/pause` / `POST /api/resume` | – | `{ ok: true }` |
| `POST /api/speedlimit` | `{ bps: number }` (0 = aus) | `{ ok: true }` |
| `POST /api/jobs/:id/pause` / `resume` | – | `{ ok: true }` |
| `POST /api/jobs/:id/ignore-space` | – | `{ ok: true }` („Trotzdem laden“) |
| `POST /api/jobs/:id/move` | `{ index: number }` (0 = ganz oben) | `{ ok: true }` |
| `PATCH /api/jobs/:id` | `{ name?, password?, category? }` | `{ ok: true }` |
| `DELETE /api/jobs/:id?files=1` | – | `{ ok: true }` (files=1 löscht auch Teil-Downloads) |
| `GET /api/jobs/:id/nzb` | – | NZB-Datei (Export) |
| `POST /api/history/:id/retry` | – | `{ ok: true }` |
| `POST /api/history/:id/delete-files` | – | `{ ok, message }` (löscht den Ordner und den Eintrag) |
| `DELETE /api/history/:id` / `POST /api/history/clear` | – | `{ ok: true }` |
| `GET /api/config` / `PUT /api/config` | `Config` | `Config` |
| `POST /api/settings/export` | `{ sections, secrets, password }` | Einstellungsdatei |
| `POST /api/settings/import-preview` | `{ file, password }` | Inhalt und Warnungen |
| `POST /api/settings/import` | `{ file, password, sections }` | `{ applied, notes, config }` |
| `POST /api/servers/test` | `ServerConfig` | `{ ok, message, latencyMs }` |
| `GET /api/search?q=…` | – | `{ items, total, errors }` (ohne Download-Links) |
| `POST /api/search/grab` | `{ indexerId, guid, title, paused? }` | `{ id }` |
| `POST /api/indexers/test` / `GET /api/indexers/categories` | `IndexerConfig` / – | `{ ok, message }` / Kategorien |
| `GET /api/log` | – | `LogEntry[]` (letzte 500) |
| `POST /api/tools/rescan` | – | `FoundTools` |
| `POST /api/integration/nzb-handler` | – | `{ message }` |
| `GET /api/integration/mcp` | – | Einrichtungsbefehl für den KI-Zugriff |
| `GET /api/update` | – | `{ version, canInstall, phase, latest, ready, url, lastCheck, error, updatedTo }` |
| `POST /api/update/check` | – | sucht jetzt (und lädt bei eingeschalteter Automatik), Antwort wie `GET /api/update` |
| `POST /api/update/install` | – | lädt falls nötig, spielt ein und startet neu; 409, solange etwas läuft |
| `POST /api/update/seen` | – | „Aktualisiert auf …“ wurde angezeigt |
| `POST /api/shutdown` | – | `{ ok: true, installing }` (beendet NeoBinz sauber; mit `?update=1` wird danach ein geladenes Update eingespielt) |
| `POST /api/open-folder` | `{ path }` | `{ ok }` (öffnet Dateimanager) |

SABnzbd-kompatibel (für andere Programme): `GET|POST /api?mode=…&apikey=…`
mit `mode=version`, `mode=addfile` (multipart, Feld `name` oder `nzbfile`), `mode=addurl&name=<url>`,
`mode=queue`, `mode=get_cats`. Erkennung: Pfad genau `/api` (ohne Slash dahinter) und Query-Parameter `mode`.
