# NeoBinz in Rust: Regeln für die Portierung

Die Rust-Ausgabe übernimmt das Verhalten der Node/TypeScript-Ausgabe (`src/`, Tests in
`tests/`). **Das TS-Verhalten und die TS-Tests sind die Spezifikation.** Jede exportierte
Funktion bekommt ein Rust-Gegenstück (snake_case). Jeder TS-Test bekommt einen Rust-Test mit denselben
Eingaben und Erwartungen. Was im TS-Test über Mock-Server oder echte Werkzeuge läuft, läuft auch in Rust so.

## Aufbau

```
rust/
  Cargo.toml              Workspace; gemeinsame Abhängigkeiten unter [workspace.dependencies]
  crates/nb-core          Typen (types.rs), Konfiguration (config.rs), Helfer (util.rs) – fertig
  crates/nb-nzb           nzb.ts + yenc.ts
  crates/nb-nntp          nntp.ts (tokio + rustls)
  crates/nb-par2          par2.ts
  crates/nb-post          postprocess.ts + diskspace.ts
  crates/nb-indexer       indexer.ts (reqwest)
  crates/nb-integration   integration.ts + altbinz-import.ts
  app/                    engine.ts, server.ts, mcp.ts, main.ts, decode-pool.ts (Binary „neobinz“)
```

## Bauen und testen

Rust läuft in WSL (Ubuntu). Aus der Windows-Bash (Git Bash) **immer mit `MSYS_NO_PATHCONV=1`**:

```
rust/tools/cargo.sh <NAME> test -p <crate>
rust/tools/cargo-win.sh <NAME> test -p <crate>
```

- `<NAME>` ist dein eigener Build-Ordnername (z. B. `proto`, `post`, `web`). So blockieren sich
  parallele Builds nicht.
- `cargo.sh` baut und testet unter Linux.
- `cargo-win.sh` baut für `x86_64-pc-windows-gnu` (Linker: zig) und führt die Tests über die
  WSL-Interop als echte Windows-Programme aus.
- Beide müssen grün sein.

Werkzeuge für Tests:
- **Windows:** par2 liegt unter `tools\par2\par2.exe` im Repo (par2cmdline-turbo),
  7-Zip unter `C:\Program Files\7-Zip\7z.exe`.
- **WSL:** dort gibt es kein par2 und kein 7z. Tests, die sie brauchen, überspringen sich selbst, wenn das
  Werkzeug fehlt, so wie die TS-Tests (`hasPar2`).
- **Testdateien:** Du kannst sie unter Windows mit par2.exe erzeugen und unter
  `crates/<crate>/tests/data/` ablegen (klein halten, < 200 KB).

## Regeln

1. **Nur in deinen eigenen Crates arbeiten.**
   - Root-`Cargo.toml`, `Cargo.lock`-Konflikte, `nb-core` und fremde Crates nicht anfassen.
   - Fehlt etwas in nb-core, schreib es lokal in dein Crate und erwähne es im Bericht.
2. **Abhängigkeiten:** Die vorhandenen Workspace-Abhängigkeiten nutzt du über `name.workspace = true`.
   - Siehe root Cargo.toml: tokio, serde, serde_json, thiserror, quick-xml, reqwest (rustls), rustls,
     tokio-rustls, webpki-roots, crc32fast, md-5, hex, base64, rand, regex, tempfile, fs4, libc,
     windows-sys, winreg, url, percent-encoding.
   - Weitere Abhängigkeiten trägst du nur in **deine** Crate-Cargo.toml mit fester Version ein.
   - Wenige, verbreitete Crates. Keine C-Bibliotheken, die gebaut werden müssen (außer ring über rustls).
   - Cargo.toml-Syntax sorgfältig halten: Eine kaputte Member-Manifest-Datei bricht den Build aller.
3. **Asynchron:** Netzwerk und Prozesse laufen mit tokio. Reine Rechenfunktionen (Parser, Dekodierer)
   bleiben synchron und ohne tokio.
4. **Fehler:** Pro Crate ein `Error`-Typ mit thiserror.
   - Meldungen auf Deutsch wie im TS-Code, wörtlich übernehmen, wo die UI sie anzeigt.
5. **Pfade und Plattform:**
   - `std::path`, keine fest verdrahteten Trenner.
   - Windows-spezifisches mit `#[cfg(windows)]`.
   - Unix-Ausführrechte mit `#[cfg(unix)]`.
6. **Keine Panics bei fremden Eingaben** (NZB, yEnc, par2, Serverantworten, Indexer-JSON):
   - kein `unwrap()` auf Daten von außen,
   - Längen prüfen,
   - Pfade immer über `nb_core::util::sanitize_filename`.
7. **Serde:** JSON-Formate, die die UI oder die Dateien sehen, behalten camelCase.
8. **Code:** `cargo clippy` sauber halten (Warnungen beheben). Kurze deutsche Doku-Kommentare an
   öffentlichen Funktionen.
9. **Bericht am Ende:**
   - öffentliche API, je Funktion eine Zeile Signatur und Zweck,
   - Abweichungen vom TS-Verhalten mit Grund,
   - Testergebnis Linux und Windows (Anzahl bestanden).

## 0.7.2 – Wiederanlauf und Statistik

Einträge in `watch-imported.json` schützen noch vorhandene Markierungen vor einem erneuten Import.
Offene Einträge dürfen nicht nach Anzahl verdrängt werden. Beide Engines schreiben je Durchgang
eine zusammengeführte Liste. Wenn das fehlschlägt, bleiben die betroffenen Quittungen einschließlich
Auftrags-ID in `queue.json` erhalten. Regressionstests in `robustheit.test.ts` und `rust-binary.test.ts`.

Die gemeinsame Statistik-Ansicht lässt auch Monate und Jahre ohne Daten als Auswahl mit Nullwerten zu.
Beim automatischen Nachladen bleibt das fokussierte Auswahlfeld im DOM. Tests in `ui-stats.test.ts`.

## 0.7.3 – Restbefunde zum überwachten Ordner und zur Statistik

Eine Quittung oder ein Eintrag in `watch-imported.json` verschwindet nur, wenn die Markierung wirklich
weg ist: Die Abfrage scheitert mit „nicht gefunden“ (ENOENT, ENOTDIR) oder der Pfad ist keine reguläre
Datei. Jeder andere Fehler (EACCES, EIO, Netzlaufwerk) heißt „nicht abfragbar“, dann bleibt alles für den
nächsten Versuch (`marker_state` in Rust, `markerState` in Node). `.neobinz-import` als Symlink gilt als
nicht abfragbar.

Bleiben nach einem Archivier-Durchgang Quittungen offen und wurde keine erledigt, wächst der Abstand bis
zum nächsten Durchgang: 5 s, 10 s, 20 s, 40 s, höchstens 60 s. Fortschritt oder eine neu aufgetauchte NZB
setzen ihn zurück; neue NZBs werden weiter im 5-s-Takt übernommen. `queue.json` wird in diesem Durchgang
nur gespeichert, wenn sich die Quittungen seit dem letzten Speichern geändert haben, `watch-imported.json`
nur bei neuem Inhalt. In der Meldung zur Indexdatei steht jetzt auch in Rust die Fehlerursache.

Ist der überwachte Ordner leer oder nicht lesbar (Einhängepunkt ohne Laufwerk), gilt eine fehlende Markierung
ebenfalls als nicht abfragbar: Quittungen und Nachweise bleiben, beim Start und im Betrieb. Liegt genau die
Datei einer Quittung aus dem letzten Lauf wieder als `x.nzb` da, ging nur das Umbenennen verloren
(Stromausfall): Die Quittung bleibt, die Datei wird nur archiviert.

Bevor eine neue `x.nzb` markiert wird, ohne dass am Zielpfad eine Markierung liegt, verschwinden veraltete
Nachweise und Quittungen dieses Pfads (`forget_old_marker` / `forgetOldMarker`). Sonst gälte die neue Datei nach
einem Absturz als schon übernommen. Liegt beim Start eine Markierung, deren Nachweis nicht mehr passt, gibt
es eine Warnung („frühere Übernahme liegt verändert als …“).

Einmal je Start wird `watch-imported.json` aufgeräumt: Eintrag ohne Markierung entfernen, unveränderte
Markierung als `.hinzugefuegt[.n]` archivieren und danach ihren Eintrag entfernen (erst Ordner-fsync, dann
die Liste schreiben), veränderte oder nicht abfragbare Markierung samt Eintrag liegen lassen. Eine
Markierung mit Eintrag wird beim Start nie erneut übernommen, auch wenn Größe oder mtime abweichen.
Einträge anderer Ordner bleiben unverändert. Eine leere Liste wird als `[]` geschrieben.

Die Pfeile der Statistik richten ihre untere Grenze nach dem ältesten Datenmonat und dem ersten Monat des
Diagramms (`navRange` in `ui/stats-view.js`), nicht mehr nach der Auswahlliste.

Tests: `robustheit.test.ts`, `ui-stats.test.ts` (Klick-Handler), `rust-binary.test.ts` (199, 200, 201 und
500 Markierungen über vier Starts) und `watch_073_tests` in `rust/app/src/engine.rs`.
