# Befunde: Alt.Binz 0.48.9 (`C:\Claude\altbinz`)

Analyse mit REA (statisch, das Programm wurde nicht ausgeführt) plus Auswertung von Changelog und Sprachdateien.
SHA-256 `altbinz.exe`: `b4f9b270dea5fef9e1d863a699883c86160b4241245e3a2a2c88975fbb693601`.

## Aufbau

| Bestandteil | Version | Rolle |
|---|---|---|
| `altbinz.exe` | 0.48.9, 32-Bit (x86), Delphi, **UPX-gepackt** | Hauptprogramm |
| `openssl\libeay32.dll`, `ssleay32.dll` | **OpenSSL 1.0.2h (Mai 2016)** | TLS zu den Newsservern (Add-on) |
| `unrar\UnRAR.dll` | 7.00 | RAR entpacken (Add-on, RARLAB) |
| `7zip\7zxa.dll` | 24.08 | 7z entpacken (Add-on) |
| `par2\par2.exe` | par2cmdline-turbo 1.1.1 | Prüfen/Reparieren (Add-on, GPL) |

## Gefundene Probleme

1. **Veraltetes OpenSSL 1.0.2h** – seit Ende 2019 ohne Sicherheitsupdates, zahlreiche bekannte Schwachstellen;
   unterstützt kein TLS 1.3. Betrifft jede SSL-Verbindung zum Usenet-Server (inkl. Zugangsdaten).
2. **Keine Schutzmechanismen im Binary**: kein ASLR (DynamicBase aus), kein DEP/NX, kein CFG, nicht signiert.
   Zusammen mit dem Parsen von fremden Daten (NZB, yEnc, par2, RAR, NFO, RSS, HTML der Suchseiten) erhöht das
   das Risiko bei Speicherfehlern. Der Changelog nennt mehrere Abstürze genau in diesen Parsern
   (NFO-Ansicht, korrupte par2, nicht standardkonforme Subjects, korrupte Queue-Datei).
3. **UPX-Packung**: führt häufig zu Fehlalarmen von Virenscannern und verhindert tiefere statische Analyse.
4. **Nur ein Decoder-Thread / wenig Parallelität**: yEnc-Dekodierung läuft in einem Thread; par2 wird mit
   Standardwerten gestartet (`-T2`: nur 2 Dateien gleichzeitig gehasht, MD5 pro Datei ist sequenziell) –
   daher beim Prüfen oft nur 1–2 Kerne ausgelastet. UnRAR.dll entpackt weitgehend single-threaded.
5. **Sprachdateien inkonsistent**: gegenüber Englisch fehlen in Deutsch 12, Französisch 38 und Niederländisch
   39 Schlüssel; teils wegen falscher Groß-/Kleinschreibung (`PAR2_…` statt `par2_…`), wodurch Menüeinträge
   des par2-Tabs unübersetzt bleiben.
6. **Suchseiten-Scraping bricht regelmäßig** (Changelog: Binsearch, NZBIndex, NZBKing mehrfach „fixed“,
   Newzleech/nzbclub/aeton/nzb.cc entfernt) – Wartungsaufwand ohne stabile Schnittstelle.
7. **Nur Windows** (32-Bit-Delphi/VCL).

## Grenzen dieser Analyse

Der Code selbst ist UPX-gepackt; REA/Ghidra sah nur den Entpacker-Stub (22 Funktionen). Für eine Analyse
einzelner Funktionen müsste die Datei erst mit UPX entpackt werden (`upx -d`, Werkzeug nicht installiert).
Für den Neubau war das nicht nötig: Funktionsumfang und Fehlerhistorie ergeben sich aus Sprachdateien
(alle Dialoge/Menüs) und Changelog.

## Wie NeoBinz das löst

| Problem | NeoBinz |
|---|---|
| OpenSSL 1.0.2 | aktuelles TLS aus Node.js (OpenSSL 3, TLS 1.3), Zertifikatsprüfung standardmäßig an |
| Speicherfehler in Parsern | speichersichere Sprache (TypeScript/JS), Dateinamen bereinigt, Path-Traversal-Schutz |
| korrupte Queue-Datei | atomares Speichern (tmp + rename) + `.bak`, Wiederherstellung beim Start |
| 1 Kern | Worker-Pool für yEnc, par2 mit `-t`/`-T`/`-m`, 7-Zip `-mmt`, Nachbearbeitung parallel zum Download |
| nur Windows | läuft auf Windows und Linux (Node.js), Oberfläche im Browser-App-Fenster |
| Suchseiten-Scraping | ausgelagert an NZB-Monkey (wird dort gepflegt), Anbindung über SABnzbd-API |
