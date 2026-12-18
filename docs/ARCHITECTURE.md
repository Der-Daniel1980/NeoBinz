# NeoBinz – Architektur und Modulverträge

NeoBinz ist ein Usenet-NZB-Downloader (funktionaler Nachfolger von Alt.Binz) für
Windows und Linux. Laufzeit: **Node.js ≥ 22.18** mit eingebautem Type-Stripping –
Quellcode ist TypeScript, wird aber ohne Build direkt mit `node src/main.ts` gestartet.

## Grundregeln für allen Code

- **Keine npm-Abhängigkeiten.** Nur `node:`-Module (net, tls, fs, crypto, zlib, http, child_process, …).
- **Nur löschbares TypeScript**: keine `enum`, kein `namespace`, keine Parameter-Properties
  (`constructor(private x)`), keine Decorators. Imports immer mit `.ts`-Endung
  (`import { parseNzb } from './nzb.ts'`) und `import type` für reine Typen.
- ES-Module (`"type": "module"`). Gemeinsame Typen stehen in `src/types.ts` – nicht duplizieren.
- Plattformneutral: `node:path` benutzen, keine festen `\`/`/`, keine Shell-Strings
  (immer `spawn(cmd, argsArray, { shell: false })`).
- Sicherheit: Dateinamen aus NZB/yEnc/par2/Archiven sind **nicht vertrauenswürdig** →
  immer mit `sanitizeFilename()` aus `src/util.ts` bereinigen (kein `..`, keine Pfadtrenner,
  keine reservierten Windows-Namen, keine Steuerzeichen, max. 200 Zeichen).
- Tests: `node:test` + `node:assert/strict`, Dateien `tests/*.test.ts`. Ausführen mit `node --test tests/`.
- Texte für Menschen (Logmeldungen, PostResult.message) auf Deutsch.

## Module

| Datei | Inhalt | Verantwortlich |
|---|---|---|
| `src/types.ts` | gemeinsame Typen | Lead |
| `src/util.ts` | sanitizeFilename, formatBytes, id(), TokenBucket | Lead |
| `src/nzb.ts` | NZB parsen/erzeugen | Agent A |
| `src/yenc.ts` | yEnc-Decoder (+ Encoder für Tests) | Agent A |
| `src/nntp.ts` | NNTP-Client (TLS, AUTHINFO, BODY) | Agent A |
| `src/par2.ts` | par2-Parser + Deobfuskierung | Agent B |
| `src/postprocess.ts` | Tools finden, prüfen/reparieren/entpacken | Agent B |
| `src/integration.ts` | .nzb-Dateizuordnung, NZB-Monkey-Konfiguration | Agent B |
| `src/config.ts` | Konfiguration laden/speichern | Lead |
| `src/engine.ts` | Warteschlange, Download-Planung, Dateizusammenbau | Lead |
| `src/server.ts` | HTTP: REST-API, SSE, SABnzbd-API, statische UI | Lead |
| `src/main.ts` | CLI, Einzelinstanz, Fenster öffnen | Lead |
| `ui/` | Weboberfläche (index.html, app.js, style.css) | Agent C |

### `src/nzb.ts`
```ts
export function parseNzb(xml: string): NzbDocument;     // wirft Error mit deutscher Meldung bei ungültigem NZB
export function serializeNzb(doc: NzbDocument): string; // gültiges NZB 1.1 XML inkl. <head><meta>
export function filenameFromSubject(subject: string): string | null;
```
- Eigener kleiner XML-Parser (kein DOM in Node). Muss XML-Entities (`&amp;` `&quot;` `&#123;` `&#x1F;`) dekodieren,
  `<![CDATA[...]]>` und Kommentare tolerieren, Attribute in `'` und `"`.
- message-id ohne `<>`; Segmente nach `number` sortieren, doppelte Nummern entfernen.
- Passwort aus `<meta type="password">` und als Fallback aus dem Titel-Muster `{{passwort}}` im Dateinamen
  (das macht NZB-Monkey so) – letzteres übernimmt der Aufrufer, nicht parseNzb.
- `filenameFromSubject`: zuerst Text in `"…"`, sonst yEnc-Muster `name.ext yEnc (1/50)`, sonst null.

### `src/yenc.ts`
```ts
export class YencError extends Error {}
export function decodeYenc(body: Buffer): YencPart;     // body = Artikelrumpf ohne Dot-Stuffing, mit CRLF
export function encodeYenc(data: Buffer, opts: { name: string; fileSize: number; part?: number; total?: number; begin?: number; lineLength?: number }): Buffer; // für Tests/Mockserver
```
- Schnell: ein Durchlauf über den Buffer, vorallozierter Ausgabe-Buffer, keine String-Konvertierung der Daten.
- `=ybegin`-Zeile kann vor Textzeilen stehen (Header-Müll ignorieren). `name=` ist immer das letzte Feld der Zeile.
- CRC32 mit `zlib.crc32` (Node ≥ 22.2) – `pcrc32` bei Multipart, `crc32` bei Single-Part.
- Fehlendes `=yend` → trotzdem Daten zurückgeben, `crcOk=false`.

### `src/nntp.ts`
```ts
export class ArticleNotFoundError extends Error {}     // 423/430
export class NntpError extends Error { code: number }  // andere Fehlercodes
export interface NntpOptions { host; port; ssl; rejectUnauthorized; username; password; timeoutMs?: number }
export class NntpConnection {
  constructor(opts: NntpOptions);
  connect(): Promise<void>;                 // Begrüßung (200/201), AUTHINFO USER/PASS (281), sonst NntpError
  body(messageId: string): Promise<Buffer>; // "BODY <id>" → Rumpf ohne Dot-Stuffing/Terminator, CRLF bleibt
  quit(): Promise<void>;
  close(): void;
  readonly connected: boolean;
  onBytes: ((n: number) => void) | null;    // wird für jedes empfangene Datenpaket aufgerufen (Speedanzeige)
}
export async function testServer(opts: NntpOptions): Promise<{ ok: boolean; message: string; latencyMs: number }>;
```
- Effizienter Empfang: Chunks sammeln, Terminator `\r\n.\r\n` über Chunkgrenzen hinweg erkennen,
  Dot-Unstuffing (`..` am Zeilenanfang → `.`) in einem Durchlauf.
- Timeout (Standard 60 s) → Verbindung schließen, Fehler werfen. Nach Fehler ist die Verbindung unbrauchbar (`connected=false`).

### `src/par2.ts`
```ts
export interface Par2FileEntry { fileId: string; name: string; size: number; md5: string; md5_16k: string }
export interface Par2Info { setId: string; files: Par2FileEntry[]; recoveryBlocks: number; isPar2: boolean }
export function parsePar2(buf: Buffer): Par2Info;          // tolerant gegenüber kaputten Paketen
export async function isPar2File(path: string): Promise<boolean>; // Magic "PAR2\0PKT"
export async function deobfuscate(dir: string, log: (m: string) => void): Promise<Array<{ from: string; to: string }>>;
```
- `deobfuscate`: alle par2-Dateien im Ordner (per Magic, nicht nur per Endung) parsen, für jede Nicht-par2-Datei
  MD5 der ersten 16 KiB berechnen, bei Treffer auf den Namen aus par2 umbenennen (sanitizeFilename!). Kollisionen
  nicht überschreiben. Zusätzlich: par2-Dateien selbst auf `<basis>.par2` / `<basis>.volXX+YY.par2` umbenennen,
  wenn sie verschleiert sind.

### `src/postprocess.ts`
```ts
export async function findTools(paths: ToolPaths): Promise<FoundTools>;
export async function runPostProcess(job: PostJob, cfg: PostConfig, tools: FoundTools,
  log: (m: string) => void, onStage: (s: PostStage) => void): Promise<PostResult>;
```
- Tools suchen: zuerst konfigurierte Pfade, dann PATH (`par2`, `par2cmdline`, `7z`, `7zz`, `7za`, `unrar`), unter Windows
  zusätzlich `%ProgramFiles%\7-Zip\7z.exe`, `%ProgramFiles%\WinRAR\UnRAR.exe` und `<app>/tools/…`.
- Ablauf: deobfuscate → par2 verify (`par2 v -q <datei.par2>`) → bei Schaden `par2 r` → entpacken
  (erstes Volume erkennen: `.rar`, `.part1.rar`/`.part01.rar`, `.r00`-Stil, `.7z`, `.7z.001`, `.zip`) mit 7-Zip
  (`7z x -y -p<pw> -o<ziel>`; ohne Passwort `-p-`), Fallback unrar → Archive/par2 löschen wenn konfiguriert →
  ggf. Wurzelordner entfernen → Skript.
- Kein Archiv vorhanden → Dateien nach `targetDir` verschieben.
- Nach dem Entpacken prüfen, dass alle Dateien innerhalb von targetDir liegen (Path-Traversal-Schutz).
- Prozesse ohne Shell starten, stdout/stderr ins Log; Abbruch-Erkennung über Exit-Code.

### `src/integration.ts`
```ts
export async function registerNzbHandler(launcher: { command: string; args: string[] }): Promise<string>; // Rückgabe: Meldung
export async function findNzbMonkeyConfig(): Promise<string | null>;
export async function configureNzbMonkey(configPath: string, opts: { host: string; port: number; apiKey: string }): Promise<string>;
```
- Windows: `reg.exe add HKCU\Software\Classes\.nzb` → ProgID `NeoBinz.nzb`, `shell\open\command`.
- Linux: `~/.local/share/applications/neobinz.desktop` mit `MimeType=application/x-nzb;`, dann
  `xdg-mime default neobinz.desktop application/x-nzb` (+ `update-desktop-database` falls vorhanden).
- NZB-Monkey-Konfiguration (TOML-artig, `config.txt` neben der exe bzw. `~/.config/nzb-monkey-go.conf`):
  `[GENERAL] target = "SABNZBD"`, `[SABNZBD] host/port/ssl=false/nzbkey/basepath=""`. Vorhandene Datei
  zeilenweise ändern (Kommentare erhalten), Backup `*.bak` anlegen.

## HTTP-API (für die UI) – `http://127.0.0.1:6790`

Alle Antworten JSON. Fehler: HTTP 4xx/5xx mit `{ "error": "Meldung" }`.

| Methode & Pfad | Body | Antwort |
|---|---|---|
| `GET /api/state` | – | `StateView` |
| `GET /api/events` | – | Server-Sent Events: `event: state` (StateView, ca. 1×/s), `event: log` (LogEntry) |
| `POST /api/add?name=<datei.nzb>` | NZB-Inhalt roh (`application/x-nzb`) | `{ ids: string[] }` |
| `POST /api/addurl` | `{ url, name? }` | `{ ids }` |
| `POST /api/pause` / `POST /api/resume` | – | `{ ok: true }` |
| `POST /api/speedlimit` | `{ bps: number }` (0 = aus) | `{ ok: true }` |
| `POST /api/jobs/:id/pause` / `resume` | – | `{ ok: true }` |
| `POST /api/jobs/:id/move` | `{ index: number }` (0 = ganz oben) | `{ ok: true }` |
| `PATCH /api/jobs/:id` | `{ name?, password?, category? }` | `{ ok: true }` |
| `DELETE /api/jobs/:id?files=1` | – | `{ ok: true }` (files=1 löscht auch Teil-Downloads) |
| `GET /api/jobs/:id/nzb` | – | NZB-Datei (Export) |
| `POST /api/history/:id/retry` | – | `{ ok: true }` |
| `DELETE /api/history/:id` / `POST /api/history/clear` | – | `{ ok: true }` |
| `GET /api/config` / `PUT /api/config` | `Config` | `Config` |
| `POST /api/servers/test` | `ServerConfig` | `{ ok, message, latencyMs }` |
| `GET /api/log` | – | `LogEntry[]` (letzte 500) |
| `POST /api/tools/rescan` | – | `FoundTools` |
| `POST /api/integration/nzb-handler` | – | `{ message }` |
| `GET /api/integration/nzbmonkey` | – | `{ configPath: string \| null }` |
| `POST /api/integration/nzbmonkey` | `{ configPath }` | `{ message }` |
| `POST /api/open-folder` | `{ path }` | `{ ok }` (öffnet Dateimanager) |

SABnzbd-kompatibel (für NZB-Monkey & andere Tools): `GET|POST /api?mode=…&apikey=…`
mit `mode=version`, `mode=addfile` (multipart, Feld `name` oder `nzbfile`), `mode=addurl&name=<url>`,
`mode=queue`, `mode=get_cats`. Erkennung: Pfad genau `/api` (ohne Slash dahinter) und Query-Parameter `mode`.
