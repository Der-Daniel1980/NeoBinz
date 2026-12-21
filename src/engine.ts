// Download-Engine: Warteschlange, Verteilung der Artikel auf Server/Verbindungen,
// Zusammenbau der Dateien, Persistenz und Übergabe an die Nachbearbeitung.
import { promises as fs, existsSync, statSync, readFileSync } from 'node:fs';
import { createHash, randomBytes } from 'node:crypto';
import type { FileHandle } from 'node:fs/promises';
import { join, basename, dirname, resolve, parse } from 'node:path';
import { planSpace, looksLikeArchive, volumeInfo, type SpaceJob } from './diskspace.ts';
import { EventEmitter } from 'node:events';
import type {
  Config, NzbDocument, NzbFile, NzbSegment, YencPart, JobView, HistoryView, StateView,
  LogEntry, FoundTools, JobStatus, PostStage, ServerConfig,
} from './types.ts';
import { parseNzb, serializeNzb, filenameFromSubject } from './nzb.ts';
import { NntpConnection, ArticleNotFoundError, NntpError } from './nntp.ts';
import { DecodePool } from './decode-pool.ts';
import { runPostProcess, findTools } from './postprocess.ts';
import { parsePar2File, md5First16k, isPar2File, type Par2FileEntry } from './par2.ts';
import { sanitizeFilename, id as newId, TokenBucket, sleep, formatBytes, isWithin, isStrictlyInside, truncateUtf8, redactSecrets } from './util.ts';
import { addBytes, addJob, emptyStats, mergeStats, normalizeStats, seedFromHistory, statsView, type Stats, type StatsView } from './stats.ts';
import { dataDir, writeJsonAtomic, writeFileDurable, syncDir, removeStaleTmpFiles } from './config.ts';

/** Einzige Quelle der Versionsnummer ist package.json (wird mit installiert). */
export const VERSION: string = (() => {
  try { return String(JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version || '0.0.0'); }
  catch { return '0.0.0'; }
})();

const PENDING = 0, ACTIVE = 1, DONE = 2, FAILED = 3;
const MAX_SOFT_ERRORS = 4; // Artikelfehler (BODY-Code ≠ 222/430, Abbruch mitten im Rumpf) pro Segment & Server, danach wie "nicht gefunden"

/**
 * Testmodus NEOBINZ_TEST_FAST=1 (wie in Rust): Server-Backoff 1 s → 2 s → 4 s (höchstens 4 s),
 * Verbindungslimit 1–2 s statt 20–40 s, Fertigstellen nach 0,2 … 3,2 s statt 2 … 32 s.
 */
function testFast(): boolean {
  return process.env.NEOBINZ_TEST_FAST === '1';
}
/** Verbindungs-/Serverfehler: 5 s → 10 s → 20 s … höchstens 300 s. */
function nextServerBackoff(prev: number): number {
  const [first, max] = testFast() ? [1_000, 4_000] : [5_000, 300_000];
  return prev ? Math.min(prev * 2, max) : first;
}
/** Wartezeit vor dem n-ten neuen Versuch, eine Datei fertigzustellen: 2, 4, 8, 16, 32 s. */
function completeRetryDelay(attempt: number): number {
  const ms = 1000 * 2 ** Math.min(attempt, 10);
  return testFast() ? ms / 10 : ms;
}
const COMPLETE_RETRIES = 5;
/** Server gilt als ausgefallen nach so langer Fehlerserie (nur Verbindungs-/Anmeldefehler, keine BODY-Antwort) … */
const serverDownMs = () => (testFast() ? 3_000 : 30 * 60_000);
/** … wenn zugleich ein anderer Server so kürzlich erfolgreich geantwortet hat. */
const otherOkMs = () => (testFast() ? 3_000 : 5 * 60_000);
/** Liegt der letzte Fehler so lange zurück (länger als die größte Sperre), beginnt eine neue Fehlerserie. */
const seriesGapMs = () => (testFast() ? 8_000 : 10 * 60_000);
/** Lehnt ein Server Abrufe so lange ab (Kontingent, Konto), übernehmen andere Server – ohne 30 min Wartezeit. */
const rejectDownMs = () => (testFast() ? 3_000 : 2 * 60_000);
/** Ausfall nach erneutem Fehler in der Probezeit: Dauer verdoppelt, höchstens so lange. */
const MAX_DOWN_MS = 4 * 60 * 60_000;
/** Limit-Meldungen ohne eine einzige offene Verbindung: so lange still abwarten, danach als Serverfehler. */
const limitGraceMs = () => (testFast() ? 3_000 : 5 * 60_000);
/** Abbruch vor der Statuszeile zählt als Artikelfehler, wenn derselbe Server so kürzlich auf BODY antwortete. */
const RECENT_BODY_MS = 60_000;
/**
 * Quittung des überwachten Ordners (queue.json → `watchPending`): Markierung (Pfad, Größe, mtime in ms)
 * und der daraus angelegte Auftrag. Quittungen aus 0.6.2 haben kein `jobId`.
 */
type WatchReceipt = { path: string; size: number; mtime: number; jobId?: string; jobDone?: true };
type FileId = { size: number; mtime: number; isFile: boolean };

/** mtime in ganzen Millisekunden, abgerundet aus Nanosekunden (wie Rust `as_millis()`). */
export function mtimeMsFromNs(ns: bigint): number {
  return Number(ns / 1_000_000n);
}

/** „Nicht vorhanden“ (im Unterschied zu „nicht abfragbar“, z. B. EACCES, EIO, Netzlaufwerk-Fehler). */
const isMissing = (e: any): boolean => e?.code === 'ENOENT' || e?.code === 'ENOTDIR';

/**
 * Größe und mtime (ms, aus ns abgerundet) ohne Symlinks zu folgen; `null` nur, wenn wirklich nicht vorhanden
 * (ENOENT, ENOTDIR). Jeder andere Fehler wird geworfen: Der Pfad ist dann nicht abfragbar, nicht weg.
 */
async function fileId(p: string): Promise<FileId | null> {
  try {
    const st = await fs.lstat(p, { bigint: true });
    return { size: Number(st.size), mtime: mtimeMsFromNs(st.mtimeNs), isFile: st.isFile() };
  } catch (e) {
    if (isMissing(e)) return null;
    throw e;
  }
}

/** Zustand einer Markierung: vorhanden (Größe, mtime), wirklich weg (`missing`) oder nicht abfragbar (`unknown`). */
type MarkerState = { size: number; mtime: number } | 'missing' | 'unknown';

/** Ist der Ordner lesbar und enthält mindestens einen Eintrag? (liest höchstens einen Block) */
async function dirHasEntries(dir: string): Promise<boolean> {
  try {
    const d = await fs.opendir(dir);
    try { return (await d.read()) !== null; } finally { await d.close(); }
  } catch { return false; }
}

/**
 * Nur „wirklich weg“ darf eine Quittung oder einen Nachweis entfernen: lstat scheitert mit ENOENT/ENOTDIR oder
 * der Pfad ist keine reguläre Datei. Jeder andere Fehler heißt „nicht abfragbar“ (behalten, später erneut versuchen).
 * Ist der überwachte Ordner `dir` leer oder nicht lesbar, gilt eine fehlende Markierung ebenfalls als nicht abfragbar:
 * so sieht ein Einhängepunkt ohne eingehängtes Laufwerk aus. Geprüft wird das erst nach der Markierung, damit auch
 * ein Aushängen mitten im Durchgang zählt.
 * `long` ist `.neobinz-import`: als Symlink wird der Ordner nie angefasst (Markierung gilt als nicht abfragbar).
 */
async function markerState(claimed: string, dir: string, long: string): Promise<MarkerState> {
  const st = await markerStat(claimed, long);
  return st === 'missing' && !(await dirHasEntries(dir)) ? 'unknown' : st;
}

async function markerStat(claimed: string, long: string): Promise<MarkerState> {
  try {
    if (dirname(claimed) === long) {
      const d = await fs.lstat(long);
      if (d.isSymbolicLink()) return 'unknown';
      if (!d.isDirectory()) return 'missing';
    }
    const st = await fileId(claimed);
    return st?.isFile ? { size: st.size, mtime: st.mtime } : 'missing';
  } catch (e) {
    return isMissing(e) ? 'missing' : 'unknown';
  }
}

/**
 * Ursprünglicher Name `x.nzb` zu einer Markierung im überwachten Ordner `dir` (`x.nzb.wird-hinzugefuegt` bzw.
 * `.neobinz-import/x.nzb`); `null`, wenn der Pfad keine Markierung dieses Ordners ist.
 */
function watchOrigName(dir: string, long: string, claimed: string): string | null {
  const name = basename(claimed);
  let base: string;
  if (dirname(claimed) === long) base = name;
  else if (resolve(dirname(claimed)) === resolve(dir) && name.endsWith('.wird-hinzugefuegt')) base = name.slice(0, -'.wird-hinzugefuegt'.length);
  else return null;
  return /\.nzb$/i.test(base) ? base : null;
}

/** Erneutes Archivieren offener Quittungen: 5 s → 10 s → 20 s → 40 s → höchstens 60 s. */
const WATCH_RETRY_MS = 5_000;
const WATCH_RETRY_MAX_MS = 60_000;
/** Der Takt (5 s) darf etwas früher kommen, ohne dass ein fälliger Durchgang ausfällt. */
const WATCH_RETRY_SLACK_MS = 250;

/** Nächster Abstand nach einem Durchgang, der offene Quittungen übrig ließ, ohne Fortschritt (0 = noch keiner). */
export function nextWatchRetryMs(prev: number): number {
  return prev ? Math.min(prev * 2, WATCH_RETRY_MAX_MS) : WATCH_RETRY_MS;
}

/** Höchstlänge eines Dateinamens (Byte) und Platz für die längste Ausweichnummer. */
const ARCHIVE_NAME_MAX = 255;
const ARCHIVE_NUM_RESERVE = '.99999'.length;
const ARCHIVE_MAX_NUM = 99_999;
const ARCHIVE_MAX_TRIES = 10_000;
/** Größere Dateien gelten beim Vergleich „schon archiviert?“ nie als identisch. */
const ARCHIVE_IDENTICAL_MAX = 64 * 1024 * 1024;

/**
 * Archivname ohne Nummer: `<name>.<suffix>`. Wäre `<name>.<suffix>.99999` länger als 255 Byte, wird
 * nur der Teil vor `.nzb` UTF-8-sicher gekürzt, die Endung `.nzb` bleibt immer erhalten.
 */
export function watchArchiveBase(name: string, suffix: string): string {
  const tail = '.' + suffix;
  const tailBytes = Buffer.byteLength(tail);
  if (Buffer.byteLength(name) + tailBytes + ARCHIVE_NUM_RESERVE <= ARCHIVE_NAME_MAX) return name + tail;
  const ext = /\.nzb$/i.test(name) ? name.slice(-4) : '';
  const stem = ext ? name.slice(0, -4) : name;
  return truncateUtf8(stem, ARCHIVE_NAME_MAX - ARCHIVE_NUM_RESERVE - tailBytes - ext.length) + ext + tail;
}

/** Ist `target` schon eine Kopie von `source` (gleiche Datei oder gleiche Größe und gleiche Bytes, höchstens 64 MB)? */
async function sameContent(source: string, target: string): Promise<boolean> {
  try {
    const [a, b] = await Promise.all([fs.stat(source, { bigint: true }), fs.lstat(target, { bigint: true })]);
    if (!b.isFile() || !a.isFile()) return false;
    // dieselbe Datei (Hardlink): nur mit exakten dev/ino; unter Windows nur Größe und Bytes (wie Rust)
    if (process.platform !== 'win32' && a.dev === b.dev && a.ino === b.ino) return true;
    if (a.size !== b.size || a.size > BigInt(ARCHIVE_IDENTICAL_MAX)) return false;
    const [x, y] = await Promise.all([fs.readFile(source), fs.readFile(target)]);
    return x.equals(y);
  } catch { return false; }
}

async function pathExists(p: string): Promise<boolean> {
  return fs.lstat(p).then(() => true, () => false);
}

/**
 * Legt `source` unter `target` ab, ohne etwas zu überschreiben: Hardlink, sonst Kopie über
 * `<target>.neobinz-tmp` (fsync) und dann Hardlink bzw. „existiert nicht“ + rename.
 * Ergebnis `exists`: der Zielname ist schon belegt (nichts verändert).
 */
async function placeNoOverwrite(source: string, target: string): Promise<'placed' | 'exists'> {
  try {
    await fs.link(source, target);
    return 'placed';
  } catch (e: any) {
    if (e?.code === 'EEXIST') return 'exists';
    if (await pathExists(target)) return 'exists';
    if (!(await pathExists(source))) throw e;
  }
  // Dateisystem ohne Hardlinks (FAT, exFAT, manche Netzlaufwerke)
  // zu langer Name: versteckter Zufallsname im selben Ordner (wie Rust)
  const tmp = Buffer.byteLength(basename(target) + '.neobinz-tmp') > ARCHIVE_NAME_MAX
    ? join(dirname(target), `.${randomBytes(6).toString('hex')}.neobinz-tmp`)
    : target + '.neobinz-tmp';
  try {
    await fs.copyFile(source, tmp);
    const fh = await fs.open(tmp, 'r+');
    try { await fh.sync(); } finally { await fh.close(); }
    try {
      await fs.link(tmp, target);
    } catch (e: any) {
      if (e?.code === 'EEXIST' || (await pathExists(target))) {
        await fs.rm(tmp, { force: true }).catch(() => {});
        return 'exists';
      }
      await fs.rename(tmp, target);
      return 'placed';
    }
    await fs.rm(tmp, { force: true }).catch(() => {});
    return 'placed';
  } catch (e) {
    await fs.rm(tmp, { force: true }).catch(() => {});
    throw e;
  }
}

/**
 * Archiviert eine Markierung als `<name>.<suffix>`, `.1`, `.2` … (nie überschreibend). Beginnt nach
 * einmaligem Lesen des Ordners bei der kleinsten freien Nummer; höchstens 10 000 Versuche (und
 * Nummer ≤ 99 999), sonst Fehler. `recover` (Markierung aus einem früheren Lauf): ein schon vorhandenes,
 * inhaltlich identisches Archiv (Absturz zwischen Ablegen und Löschen) zählt als erledigt, dann wird nur
 * die Quelle gelöscht. Ohne `recover` bekommt jede Übernahme ihr eigenes Archiv, auch bei gleichem Inhalt.
 */
async function archiveWatch(source: string, orig: string, suffix: string, recover = false): Promise<void> {
  const dir = dirname(orig);
  await archiveWatchIn(dir, source, orig, suffix, recover);
  // Ablage und Löschen der Markierung dauerhaft machen, bevor die Quittung entfernt wird (nicht unter Windows)
  await syncDir(dir);
  if (resolve(dirname(source)) !== resolve(dir)) await syncDir(dirname(source));
}

async function archiveWatchIn(dir: string, source: string, orig: string, suffix: string, recover: boolean): Promise<void> {
  const base = watchArchiveBase(basename(orig), suffix);
  const cand = (n: number) => join(dir, n ? `${base}.${n}` : base);
  const names = new Set(await fs.readdir(dir).catch(() => [] as string[]));
  let n = 0;
  for (; n <= ARCHIVE_MAX_NUM && names.has(basename(cand(n))); n++) {
    if (recover && (await sameContent(source, cand(n)))) { await fs.unlink(source); return; }
  }
  for (let tries = 0; tries < ARCHIVE_MAX_TRIES && n <= ARCHIVE_MAX_NUM; tries++, n++) {
    const target = cand(n);
    if (!names.has(basename(target)) && (await placeNoOverwrite(source, target)) === 'placed') {
      await fs.unlink(source);
      return;
    }
    if (recover && (await sameContent(source, target))) { await fs.unlink(source); return; }
  }
  throw new Error('Alle Ausweichnamen belegt');
}

const SAVE_BACKOFF_MS = 3_000;          // Speichern: 3 s → 6 s → 12 s … höchstens 60 s
const SAVE_BACKOFF_MAX_MS = 60_000;
const SAVE_INTERVAL_MS = 3_000;         // der Takt speichert höchstens alle 3 s
const STATS_SAVE_MS = 60_000;         // Statistik: geladene Bytes höchstens minütlich speichern
/** Namensteil eines Job-Ordners vor `.<12 Hex>` in Byte (UTF-8). */
const JOB_DIR_STEM_BYTES = 200;

function errMsg(e: any): string {
  return String(e?.message ?? e);
}

interface JobFile {
  index: number;
  nzb: NzbFile;
  subjectName: string | null;
  yencName: string | null;
  fileSize: number | null;      // aus yEnc
  status: Uint8Array;           // pro Segment
  tried: Uint32Array;           // Bitmaske der Server, die "nicht gefunden" meldeten
  softErrors: Uint8Array;
  cursor: number;               // erstes evtl. noch offenes Segment
  doneBytes: number;
  failedBytes: number;
  totalBytes: number;
  segDone: number;
  segFailed: number;
  crcErrors: number;
  isPar2: boolean;
  isRecovery: boolean;
  held: boolean;                // Recovery-par2 wird nur bei Bedarf geladen
  skipped: boolean;             // nicht benötigt
  finished: boolean;
  finalName: string | null;
  completeError: string | null; // Fertigstellen (truncate/rename) endgültig gescheitert
  completeTries: number;        // Fehlversuche beim Fertigstellen (nicht gespeichert)
  handle: FileHandle | null;
  opening: Promise<FileHandle> | null;
  writes: number;               // laufende Schreibvorgänge
  checking: boolean;            // evtl. schon vorhanden: erst nur Segment 0 laden und gegen par2 prüfen
  md5ok: boolean;               // vollständige MD5 stimmt mit dem par2-Index überein (übernommene Datei)
}

interface Job {
  id: string;
  name: string;
  password: string | null;
  category: string | null;
  added: number;
  started: number | null;
  paused: boolean;
  status: JobStatus;
  message: string | null;
  dir: string;
  nzb: NzbDocument;
  files: JobFile[];
  retry: Array<{ f: JobFile; s: number }>; // Segmente, die ein Backup-Server versuchen soll
  active: number;
  deleted: boolean;
  recoveryUnheld: boolean;
  postRetried: boolean;
  bytesWindow: number;
  speedBps: number;
  log: string[];
  postPct: number | null;
  postDetail: string | null;
  adoptDirs: string[];          // Ordner mit evtl. schon vorhandenen Dateien (früherer/abgebrochener Versuch)
  adoptedFrom: Set<string>;     // Ordner, aus denen tatsächlich per MD5 übernommen wurde (nur diese werden aufgeräumt)
  checkTotal?: number;          // Anzahl Dateien, die zu Beginn der Prüfung offen waren
  postQueued?: boolean;         // steht in der Nachbearbeitung (nicht doppelt einreihen)
  par2Entries: Par2FileEntry[] | null; // Dateiliste mit MD5 aus der par2-Indexdatei
  existing: Array<{ path: string; size: number }> | null;
  spaceIgnore: boolean;         // Nutzer: trotz Platzwarnung laden
  spaceBlocked: boolean;        // wartet, bis genug Speicher frei ist
  spaceNote: string | null;     // Hinweis zum Speicherplatz
  spaceChecked: boolean;        // erst nach der ersten Platzprüfung starten
}

interface Task { job: Job; f: JobFile; s: number; seg: NzbSegment }

interface ServerRuntime {
  cfg: ServerConfig;
  bit: number;
  active: number;
  errors: number;
  lastError: string | null;
  blockedUntil: number;         // gesperrt (Verbindungs-/Server-Fehler oder Verbindungslimit): bis dahin keine neue Verbindung
  backoffMs: number;            // aktuelle Sperrdauer der Fehlerserie (0 = keine Serie)
  failLogged: boolean;          // Warnung zur laufenden Fehlerserie schon geschrieben
  lastOk: number;               // letzter erfolgreich geladener Artikel / letzte erfolgreiche Anmeldung
  lastBodyOk: number;           // letzte BODY-Antwort 222 oder 430
  failingSince: number;         // Beginn der laufenden Serie aus Verbindungs-/Anmeldefehlern (0 = keine)
  down: boolean;                // seit 30 min nicht nutzbar: zählt bei levelFor nicht mehr
  downUntil: number;            // Ausfall endet hier: danach wird der Server wieder normal versucht
  lastFailAt: number;           // letzter Verbindungs-/Serverfehler der laufenden Serie
  downMs: number;               // Dauer des letzten Ausfalls (verdoppelt sich bei erneutem Fehler in der Probezeit)
  probe: boolean;               // Ausfall gerade abgelaufen: der nächste Fehler setzt sofort wieder „ausgefallen“
  rejectedSince: number;        // Beginn einer Serie von BODY-Ablehnungen (Kontingent, Konto; 0 = keine)
  probeUntil: number;           // Ende der Probezeit nach Ablauf eines Ausfalls
  limitSince: number;           // Beginn von Limit-Meldungen ohne eine einzige offene Verbindung (0 = keine)
  limitLogged: number;
  live: Set<NntpConnection>;    // angemeldete, offene Verbindungen
  usable: boolean;           // aktiviert und vollständig konfiguriert
}

export class Engine extends EventEmitter {
  cfg: Config;
  jobs: Job[] = [];
  history: HistoryView[] = [];
  logs: LogEntry[] = [];
  servers: ServerRuntime[] = [];
  paused = false;
  pauseReason: string | null = null;
  running = false;
  gen = 0;
  pool = new DecodePool();
  bucket: TokenBucket;
  tools: FoundTools = { par2: null, sevenZip: null, unrar: null };
  bytesWindow = 0;
  speedBps = 0;
  /** Download-Statistik (stats.json); geladene Bytes werden höchstens minütlich gespeichert */
  stats: Stats = emptyStats();
  statsDirty = false;
  statsSavedAt = 0;
  diskFree: number | null = null;
  wakers: Array<() => void> = [];
  postQueue: Job[] = [];
  postRunning = false;
  saveTimer: NodeJS.Timeout | null = null;
  dirty = false;
  lastSave = 0;
  saveRetryAt = 0;
  saveBackoff = 0;
  saveFailures = 0;
  timers: NodeJS.Timeout[] = [];
  watchWarned = new Set<string>();   // überwachter Ordner: Pfade, zu denen schon gewarnt wurde
  watchStartupDone = false;
  watchPending: WatchReceipt[] = [];
  /** Quittungen aus queue.json, deren Auftrag beim Start fehlte (Markierung wird erneut übernommen). */
  watchLost: WatchReceipt[] = [];
  /** Beim Start aus queue.json übernommene Quittungen (Archivieren mit Identitätsprüfung, B5). */
  watchRestored = new Set<WatchReceipt>();
  /** Zählt jede Änderung an `watchPending`; `watchSavedRev` ist der Stand im zuletzt gespeicherten queue.json. */
  watchRev = 0;
  watchSavedRev = 0;
  /** Offene Quittungen ohne Fortschritt: aktueller Abstand (0 = keiner) und frühester nächster Archivier-Durchgang. */
  watchRetryMs = 0;
  watchRetryAt = 0;
  /** NZB-Namen des letzten Durchgangs: eine neu aufgetauchte Datei setzt den Abstand zurück. */
  watchSeen = new Set<string>();

  constructor(cfg: Config) {
    super();
    this.cfg = cfg;
    this.bucket = new TokenBucket(cfg.speedLimitBps);
  }

  // ---------------------------------------------------------------- Logging
  log(level: LogEntry['level'], msg: string, job?: Job): void {
    msg = redactSecrets(msg);
    const e: LogEntry = { time: Date.now(), level, msg: job ? redactSecrets(`[${job.name}] ${msg}`) : msg };
    this.logs.push(e);
    if (this.logs.length > 500) this.logs.splice(0, this.logs.length - 500);
    if (job) {
      job.log.push(`${new Date(e.time).toLocaleTimeString('de-DE')} ${msg}`);
      if (job.log.length > 300) job.log.splice(0, job.log.length - 300);
    }
    this.emit('log', e);
  }

  // ---------------------------------------------------------------- Start/Stop
  async start(): Promise<void> {
    this.running = true;
    this.pool.start();
    await fs.mkdir(this.cfg.downloadDir, { recursive: true });
    await fs.mkdir(this.cfg.completeDir, { recursive: true });
    await fs.mkdir(join(dataDir(), 'nzb'), { recursive: true });
    await removeStaleTmpFiles(dataDir()).catch(() => 0);
    this.tools = await findTools(this.cfg.tools).catch(() => this.tools);
    await this.loadState();
    this.startWorkers();
    this.timers.push(setInterval(() => this.tick(), 1000));
    this.timers.push(setInterval(() => this.checkDisk().catch(() => {}), 10_000));
    this.timers.push(setInterval(() => this.scanWatchDir().catch(() => {}), 5_000));
    await this.checkDisk().catch(() => {});
    const t = this.tools;
    this.log('info', `NeoBinz ${VERSION} gestartet – par2: ${t.par2 ? 'ok' : 'fehlt'}, 7-Zip: ${t.sevenZip ? 'ok' : 'fehlt'}, unrar: ${t.unrar ? 'ok' : 'fehlt'}, Decoder-Threads: ${this.pool.disabled ? 1 : this.pool.size}`);
    for (const j of [...this.jobs]) {
      // Absturz/Beenden, während eine Datei auf einen neuen Fertigstellungs-Versuch wartete
      for (const f of j.files) {
        if (!f.finished && !f.checking && f.status.length > 0 && f.segDone + f.segFailed === f.status.length) {
          this.completeFile(j, f).catch((e) => this.log('error', `Datei abschließen: ${errMsg(e)}`, j));
        }
      }
      this.checkJobProgress(j);
    }
  }

  async stop(): Promise<void> {
    this.running = false;
    this.gen++;
    for (const t of this.timers) clearInterval(t);
    if (this.saveTimer) { clearTimeout(this.saveTimer); this.saveTimer = null; }
    this.wake();
    // noch nicht gezählte Bytes des laufenden Takts in die Statistik
    if (this.bytesWindow > 0) { addBytes(this.stats, this.bytesWindow); this.bytesWindow = 0; this.statsDirty = true; }
    await this.saveNow();
    for (const j of this.jobs) for (const f of j.files) await this.closeFile(f);
    await this.pool.stop();
  }

  /** IDs der Server in der Reihenfolge der `tried`-Bits. */
  serverIds(cfg: Config = this.cfg): string[] {
    return cfg.servers.slice(0, 32).map((s) => s.id);
  }

  async applyConfig(cfg: Config): Promise<void> {
    const serversChanged = JSON.stringify(cfg.servers) !== JSON.stringify(this.cfg.servers);
    const idsChanged = this.serverIds(cfg).join('\n') !== this.serverIds().join('\n');
    this.cfg = cfg;
    this.bucket.setRate(cfg.speedLimitBps);
    await fs.mkdir(cfg.downloadDir, { recursive: true }).catch(() => {});
    await fs.mkdir(cfg.completeDir, { recursive: true }).catch(() => {});
    this.tools = await findTools(cfg.tools).catch(() => this.tools);
    // Bits gehören zu Server-Positionen: ändert sich die Liste, gelten die alten Bits nicht mehr
    if (idsChanged) this.resetTried();
    if (serversChanged) this.startWorkers();
    this.recheckSpace();
    this.wake();
  }

  /** Alle `tried`-Bits der unfertigen Dateien zurücksetzen (Serverliste hat sich geändert). */
  resetTried(): void {
    for (const job of this.jobs) {
      let any = false;
      for (const f of job.files) {
        if (f.finished) continue;
        f.tried.fill(0);
        f.softErrors.fill(0);
        f.cursor = 0;
        any = true;
      }
      if (any) job.retry = job.retry.filter((r) => r.f.finished);
    }
    this.dirty = true;
  }

  /**
   * Segmente, für die kein Server mehr zuständig ist (alle zuständigen hatten sie nicht), endgültig
   * abschließen – sonst hängt der Job. Gibt es gar keinen aktivierten Server, wartet der Job stattdessen.
   */
  failUnreachableSegments(): void {
    if (!this.servers.some((s) => s.usable && !s.down)) return;
    for (const job of [...this.jobs]) {
      if (job.deleted) continue;
      for (const f of job.files) {
        if (f.finished) continue;
        for (let s = 0; s < f.status.length; s++) {
          if (f.status[s] === PENDING && f.tried[s] !== 0 && this.levelFor(f.tried[s]) === Infinity) {
            this.finishSegment({ job, f, s, seg: f.nzb.segments[s] }, FAILED, false);
          }
        }
      }
    }
  }

  async rescanTools(): Promise<FoundTools> {
    this.tools = await findTools(this.cfg.tools);
    return this.tools;
  }

  // ---------------------------------------------------------------- Worker
  startWorkers(): void {
    const gen = ++this.gen;
    const old = this.servers;
    this.servers = this.cfg.servers.slice(0, 32).map((cfg, i) => {
      const srv: ServerRuntime = {
        cfg, bit: 1 << i, active: 0, errors: 0, lastError: null, blockedUntil: 0, backoffMs: 0, failLogged: false,
        lastOk: 0, lastBodyOk: 0, failingSince: 0, down: false, downUntil: 0, lastFailAt: 0, downMs: 0, probe: false,
        rejectedSince: 0, probeUntil: 0, limitSince: 0, limitLogged: 0, live: new Set(),
        usable: cfg.enabled && !(cfg.username && !cfg.password),
      };
      // Zustand desselben Servers (gleiche ID, gleicher Zugang) übernehmen: sonst vergisst eine Serveränderung,
      // dass ein Server ausgefallen ist bzw. ein anderer eben noch lieferte – und ein Job hinge für immer.
      const prev = old.find((o) => o.cfg.id === cfg.id && o.cfg.host === cfg.host && o.cfg.port === cfg.port);
      if (prev && srv.usable) {
        srv.lastOk = prev.lastOk;
        srv.lastBodyOk = prev.lastBodyOk;
        // Fehler- und Sperrzustand nur bei gleichem Zugang (sonst bliebe z. B. ein korrigiertes Passwort gesperrt)
        const c = cfg, p = prev.cfg;
        if (c.username === p.username && c.password === p.password && c.ssl === p.ssl && c.rejectUnauthorized === p.rejectUnauthorized) {
          for (const k of ['errors', 'lastError', 'blockedUntil', 'backoffMs', 'failLogged', 'failingSince', 'down', 'downUntil',
            'lastFailAt', 'downMs', 'probe', 'probeUntil', 'rejectedSince', 'limitSince', 'limitLogged'] as const) (srv as any)[k] = prev[k];
        }
      }
      return srv;
    });
    for (const srv of this.servers) {
      if (srv.cfg.enabled && !srv.usable) srv.lastError = 'Passwort fehlt – bitte unter Einstellungen → Server eintragen';
    }
    for (const srv of this.servers) {
      if (!srv.usable) continue;
      for (let c = 0; c < srv.cfg.connections; c++) {
        // gestaffelt verbinden, um den Server nicht zu fluten
        setTimeout(() => this.runWorker(srv, gen).catch((e) => this.log('error', `Worker-Fehler: ${e?.message ?? e}`)), c * 50);
      }
    }
    // Für Segmente ohne zuständigen Server: abschließen statt hängen
    this.failUnreachableSegments();
    // Nach Serveränderung dürfen "nicht gefunden"-Segmente neu versucht werden
    for (const j of this.jobs) this.requeueFailedForNewServers(j);
  }

  wake(): void {
    const w = this.wakers;
    this.wakers = [];
    for (const f of w) f();
  }

  waitForWork(ms: number): Promise<void> {
    return new Promise((r) => {
      const t = setTimeout(() => { this.wakers = this.wakers.filter((x) => x !== done); r(); }, ms);
      const done = () => { clearTimeout(t); r(); };
      this.wakers.push(done);
    });
  }

  /**
   * Verbindungs- bzw. Serverfehler (abgelehnt, DNS, TLS, Timeout bei Aufbau/Begrüßung/Anmeldung,
   * AUTHINFO 481/482/502): Server mit Backoff sperren. Eine Warnung pro Fehlerserie.
   */
  serverFailed(srv: ServerRuntime, msg: string, rejected = false): void {
    const now = Date.now();
    // Einzelne Fehler mit langer Pause dazwischen (z. B. ein Backup-Server, der nur selten gebraucht wird)
    // sind keine durchgehende Fehlerserie: neu beginnen statt den alten Beginn weiterzuführen.
    if (srv.failingSince && now - srv.lastFailAt > seriesGapMs()) {
      srv.failingSince = 0;
      srv.rejectedSince = 0;
      srv.backoffMs = 0;
      srv.failLogged = false;
    }
    if (!srv.failingSince) srv.failingSince = now;
    if (rejected && !srv.rejectedSince) srv.rejectedSince = now;
    srv.lastFailAt = now;
    this.checkServerDown(srv, now);
    if (now < srv.blockedUntil) return; // in dieser Serie schon von einer anderen Verbindung gesperrt
    srv.backoffMs = nextServerBackoff(srv.backoffMs);
    srv.blockedUntil = now + srv.backoffMs;
    if (!srv.failLogged) {
      srv.failLogged = true;
      this.log('warn', `Server ${srv.cfg.name}: ${msg} – neuer Versuch in ${Math.ceil(srv.backoffMs / 1000)} s`);
    }
  }

  /**
   * Seit 30 min nur Verbindungs-/Anmeldefehler, während ein anderer aktivierter Server ohne Fehlerserie in den
   * letzten 5 min bzw. bis 5 min vor Beginn der Serie erfolgreich antwortete: Server für fehlende Artikel
   * überspringen. Fallen alle aus, wird nur gewartet.
   */
  checkServerDown(srv: ServerRuntime, now = Date.now()): void {
    if (srv.down || !srv.failingSince) return;
    const others = this.servers.some((o) => o !== srv && o.usable && !o.down);
    if (srv.probe && now >= srv.probeUntil) srv.probe = false; // Probezeit vorbei
    if (srv.probe && this.otherAnswering(srv, now)) {
      // erneuter Fehler direkt nach Ablauf des Ausfalls: gleich wieder überspringen, doppelt so lange
      this.markDown(srv, now, Math.min(Math.max(srv.downMs, serverDownMs()) * 2, MAX_DOWN_MS),
        `Server ${srv.cfg.name}: weiterhin nicht nutzbar – wird für fehlende Artikel übersprungen`);
      return;
    }
    if (others && srv.rejectedSince && now - srv.rejectedSince >= rejectDownMs()) {
      // Server antwortet, lehnt aber ab (Kontingent aufgebraucht, Konto abgelaufen): andere Server übernehmen
      this.markDown(srv, now, serverDownMs(), `Server ${srv.cfg.name}: lehnt Abrufe ab – andere Server übernehmen`);
      return;
    }
    if (now - srv.failingSince < serverDownMs()) return;
    if (!this.otherAnswering(srv, now)) return;
    this.markDown(srv, now, serverDownMs(), `Server ${srv.cfg.name}: seit 30 min nicht nutzbar – wird für fehlende Artikel übersprungen`); // fester Text, auch im Testmodus
  }

  /**
   * Ein anderer aktivierter Server ohne eigene Fehlerserie hat kürzlich bzw. kurz vor Beginn der Serie von `srv`
   * geantwortet (sonst hinge ein Job, dessen Hauptserver schon alles andere geliefert hat und nun untätig ist).
   * Fällt die eigene Leitung aus, scheitern alle – dann wird kein Server übersprungen.
   */
  otherAnswering(srv: ServerRuntime, now: number): boolean {
    const recent = otherOkMs();
    // (eine Fehlerserie ohne neuen Fehler seit `seriesGapMs` zählt als beendet)
    return this.servers.some((o) => o !== srv && o.usable && !o.down && (!o.failingSince || now - o.lastFailAt > seriesGapMs()) && o.lastBodyOk > 0
      && (o.lastBodyOk >= now - recent || o.lastBodyOk >= srv.failingSince - recent));
  }

  markDown(srv: ServerRuntime, now: number, ms: number, msg: string): void {
    srv.down = true;
    srv.probe = false;
    srv.downMs = ms;
    srv.downUntil = now + ms;
    this.log('warn', msg);
    this.failUnreachableSegments();
    this.wake();
  }

  /**
   * Ausfall nach Ablauf aufheben (aus tick): der Server wird wieder für neue und fehlende Artikel
   * versucht, mit frischer Fehlerserie. Sonst bliebe er bis zum Neustart übersprungen.
   */
  expireDown(now = Date.now()): void {
    for (const srv of this.servers) {
      if (!srv.down || now < srv.downUntil) continue;
      srv.down = false;
      srv.probe = true;
      srv.probeUntil = now + seriesGapMs();
      srv.failingSince = 0;
      srv.rejectedSince = 0;
      srv.backoffMs = 0;
      srv.blockedUntil = 0;
      srv.failLogged = false;
      this.log('info', `Server ${srv.cfg.name}: wird wieder versucht`);
      this.wake();
    }
  }

  /** BODY-Antwort 222 oder 430: der Server antwortet (Fehlerserie und Ausfall enden ohne Meldung). */
  bodyAnswered(srv: ServerRuntime): void {
    srv.lastBodyOk = Date.now();
    srv.failingSince = 0;
    srv.rejectedSince = 0;
    srv.down = false;
    srv.probe = false;
    srv.downMs = 0;
    this.serverOk(srv);
  }

  /** Erfolgreiche BODY-Antwort: Fehlerserie beenden. */
  serverOk(srv: ServerRuntime): void {
    srv.lastOk = Date.now();
    if (srv.lastError) srv.lastError = null;
    if (srv.failLogged) this.log('info', `Server ${srv.cfg.name}: wieder erreichbar`);
    srv.failLogged = false;
    srv.backoffMs = 0;
  }

  /** Schreibfehler beim Ablegen eines Teils: alle Downloads pausieren (einmal protokolliert). */
  diskFailed(e: any): void {
    if (this.paused) return;
    const msg = errMsg(e);
    this.paused = true;
    this.pauseReason = 'Schreibfehler';
    this.dirty = true;
    this.log('error', `Schreibfehler: ${msg} – Downloads pausiert`);
    this.wake();
    this.emit('change');
  }

  async runWorker(srv: ServerRuntime, gen: number): Promise<void> {
    let conn: NntpConnection | null = null;
    let idleSince = Date.now();
    const alive = () => this.running && this.gen === gen;
    const dropConn = () => {
      if (conn) { srv.live.delete(conn); conn.close(); }
      conn = null;
    };
    while (alive()) {
      // Gesperrter Server: keine neue Verbindung aufbauen (bestehende Verbindungen laden weiter)
      if ((!conn || !conn.connected) && Date.now() < srv.blockedUntil) {
        await this.waitForWork(Math.max(10, Math.min(1000, srv.blockedUntil - Date.now())));
        continue;
      }
      const task = this.paused ? null : this.pickTask(srv);
      if (!task) {
        if (conn && Date.now() - idleSince > 60_000) { srv.live.delete(conn); conn.quit().catch(() => {}); conn = null; }
        await this.waitForWork(1000);
        continue;
      }
      idleSince = Date.now();
      srv.active++;
      task.job.active++;
      try {
        if (!conn || !conn.connected) {
          dropConn();
          conn = new NntpConnection({
            host: srv.cfg.host, port: srv.cfg.port, ssl: srv.cfg.ssl,
            rejectUnauthorized: srv.cfg.rejectUnauthorized,
            username: srv.cfg.username, password: srv.cfg.password, timeoutMs: 60_000,
          });
          await conn.connect();
          srv.lastOk = Date.now(); // Anmeldung klappt – Zugangsdaten sind richtig
          srv.live.add(conn);
          srv.limitSince = 0;
          // während einer Fehlerserie (z. B. BODY 502 nach erfolgreicher Anmeldung) bleibt der Hinweis stehen
          if (srv.lastError && !srv.failingSince) srv.lastError = null;
        }
        const job = task.job;
        conn.onBytes = (n) => { this.bytesWindow += n; job.bytesWindow += n; };
        await this.bucket.take(task.seg.bytes);
        const body = await conn.body(task.seg.messageId);
        this.bodyAnswered(srv);
        let part: YencPart;
        try {
          part = await this.pool.decode(body);
        } catch (e: any) {
          throw Object.assign(new Error(`Dekodierfehler: ${e?.message ?? e}`), { decode: true });
        }
        // CRC-Fehler bzw. fehlendes =yend: erst einen anderen zuständigen Server versuchen
        if (part.crcOk === false && (gen !== this.gen || this.levelFor(task.f.tried[task.s] | srv.bit) !== Infinity)) {
          this.markNotFound(task, srv, gen);
          continue;
        }
        try {
          await this.writePart(task, part);
        } catch (e: any) {
          if (e && typeof e === 'object' && !e.decode) e.disk = true;
          throw e;
        }
        this.finishSegment(task, DONE, part.crcOk === false);
      } catch (e: any) {
        if (e instanceof ArticleNotFoundError || e?.decode || (e instanceof NntpError && e.badId)) {
          // 430/423, nicht dekodierbar oder ungültige Message-ID: dieser Server hat den Artikel nicht
          if (e instanceof ArticleNotFoundError) this.bodyAnswered(srv);
          this.markNotFound(task, srv, gen);
        } else if (e?.disk) {
          // Plattenfehler: Segment ohne Zählung zurück, Verbindung und Server nicht bestrafen
          this.releaseSegment(task);
          if (!task.job.deleted && !e.jobDeleted) this.diskFailed(e);
        } else if (e instanceof NntpError && (e.midBody || e.article
          // Abbruch nach BODY vor der Statuszeile: Artikelfehler, wenn der Server eben noch Artikel lieferte
          || (e.beforeStatus && srv.lastBodyOk > 0 && Date.now() - srv.lastBodyOk <= RECENT_BODY_MS))) {
          // Artikelfehler: zählt für dieses Segment, nach MAX_SOFT_ERRORS wie "nicht gefunden"
          const f = task.f;
          f.softErrors[task.s]++;
          if (f.softErrors[task.s] >= MAX_SOFT_ERRORS) {
            f.softErrors[task.s] = 0;
            this.markNotFound(task, srv, gen);
          } else {
            this.releaseSegment(task);
          }
          srv.errors++;
          srv.lastError = errMsg(e);
          if (!conn?.connected) dropConn();
        } else {
          // Verbindungs-/Serverfehler: Segment ohne Zählung zurücklegen, Server mit Backoff sperren
          this.releaseSegment(task);
          dropConn();
          const authFail = e instanceof NntpError && [481, 482, 502].includes((e as any).code);
          // Verbindungslimit: der Server meldet es so, oder andere Verbindungen laden gerade erfolgreich
          // (dann können die Zugangsdaten nicht falsch sein). Nur Verbindungen ohne Anmeldung warten, kein Fehlerhinweis.
          // Ablehnung auf BODY (Kontingent, Konto) nach erfolgreicher Anmeldung ist kein Verbindungslimit
          const rejected = e instanceof NntpError && e.rejected;
          // Ein Limit gibt es nur, wenn der Server gerade Verbindungen zulässt: ohne eine einzige offene Verbindung
          // (z. B. dauerhaft „400 service discontinued“) wäre es sonst eine Endlosschleife ohne Hinweis.
          // Ohne offene Verbindung gilt ein Limit nur 5 min lang (z. B. nach einem Neustart zählt der Anbieter alte
          // Sitzungen noch), danach als Serverfehler.
          const limitHint = e instanceof NntpError && (e.limit || (authFail && !rejected));
          if (limitHint && srv.live.size === 0 && !srv.limitSince) srv.limitSince = Date.now();
          const limit = limitHint && (srv.live.size > 0 || Date.now() - srv.limitSince < limitGraceMs());
          if (limit) {
            if (Date.now() - srv.limitLogged > 5 * 60_000) {
              srv.limitLogged = Date.now();
              this.log('warn', `Server ${srv.cfg.name}: Anbieter lässt gerade nicht alle ${srv.cfg.connections} Verbindungen zu (${e.message}) – überzählige Verbindungen versuchen es später erneut`);
            }
            const jitter = testFast() ? 1_000 + Math.random() * 1_000 : 20_000 + Math.random() * 20_000;
            srv.blockedUntil = Math.max(srv.blockedUntil, Date.now() + jitter);
          } else {
            srv.errors++;
            srv.lastError = errMsg(e);
            this.serverFailed(srv, srv.lastError, rejected && !(e instanceof NntpError && e.limit));
          }
        }
      } finally {
        srv.active--;
        task.job.active--;
      }
    }
    if (conn) srv.live.delete(conn);
    (conn as NntpConnection | null)?.quit().catch(() => {});
  }

  /**
   * Niedrigste Priorität unter den aktiven Servern, die dieses Segment noch nicht hatten. Ausgefallene
   * Server zählen nicht – außer `self` (ein ausgefallener Server darf weiter probieren, ob er wieder geht).
   */
  levelFor(tried: number, self?: ServerRuntime): number {
    let best = Infinity;
    for (const s of this.servers) {
      if (!s.usable || (tried & s.bit) || (s.down && s !== self)) continue;
      if (s.cfg.priority < best) best = s.cfg.priority;
    }
    return best;
  }

  pickTask(srv: ServerRuntime): Task | null {
    const primary = this.levelFor(0, srv);
    // viele Retry-Einträge teilen dieselben tried-Bits: Ebene nur einmal je Bitmuster berechnen
    const levels = new Map<number, number>();
    const levelOf = (tried: number) => {
      let l = levels.get(tried);
      if (l === undefined) { l = this.levelFor(tried, srv); levels.set(tried, l); }
      return l;
    };
    for (const job of this.jobs) {
      if (job.paused || job.spaceBlocked || !job.spaceChecked || job.deleted || job.status === 'done' || job.status === 'failed' || this.isPostStatus(job.status)) continue;
      // 1. Retry-Liste (Segmente, die ein anderer Server nicht hatte)
      for (let i = 0; i < job.retry.length; i++) {
        const r = job.retry[i];
        const tried = r.f.tried[r.s];
        if (tried & srv.bit) continue;
        if (levelOf(tried) !== srv.cfg.priority) continue;
        job.retry.splice(i, 1);
        if (r.f.status[r.s] !== PENDING) { i--; continue; }
        return this.claim(job, r.f, r.s);
      }
      // 2. Neue Segmente – nur Server der höchsten Priorität
      if (srv.cfg.priority !== primary) continue;
      for (const f of job.files) {
        if (f.finished || f.held || f.skipped) continue;
        if (f.checking) {
          if (f.status[0] === PENDING && f.tried[0] === 0) return this.claim(job, f, 0);
          continue;
        }
        const st = f.status;
        for (let s = f.cursor; s < st.length; s++) {
          if (st[s] === PENDING && f.tried[s] === 0) {
            if (s === f.cursor) f.cursor = s + 1;
            return this.claim(job, f, s);
          }
          if (s === f.cursor && st[s] !== PENDING) f.cursor = s + 1;
        }
      }
    }
    return null;
  }

  claim(job: Job, f: JobFile, s: number): Task {
    f.status[s] = ACTIVE;
    if (!job.started) job.started = Date.now();
    if (job.status === 'queued') job.status = 'downloading';
    return { job, f, s, seg: f.nzb.segments[s] };
  }

  releaseSegment(t: Task): void {
    if (t.f.status[t.s] !== ACTIVE) return;
    t.f.status[t.s] = PENDING;
    const tried = t.f.tried[t.s];
    if (tried === 0) t.f.cursor = Math.min(t.f.cursor, t.s);
    else if (this.levelFor(tried) === Infinity && this.servers.some((s) => s.usable && !s.down)) {
      // kein Server mehr zuständig (z. B. Backup inzwischen deaktiviert): abschließen statt hängen
      this.finishSegment(t, FAILED, false);
      return;
    } else t.job.retry.push({ f: t.f, s: t.s });
    this.wake();
  }

  markNotFound(t: Task, srv: ServerRuntime, gen = this.gen): void {
    // Worker einer alten Generation (Serverliste inzwischen geändert): das Bit gehört evtl. einem anderen
    // Server – Segment ohne Zählung zurücklegen
    if (gen !== this.gen) { this.releaseSegment(t); return; }
    const f = t.f;
    f.tried[t.s] |= srv.bit;
    if (this.levelFor(f.tried[t.s]) === Infinity) {
      this.finishSegment(t, FAILED, false);
    } else {
      f.status[t.s] = PENDING;
      t.job.retry.push({ f, s: t.s });
      this.wake();
    }
  }

  requeueFailedForNewServers(job: Job): void {
    // neu aufbauen statt anhängen: sonst wächst die Retry-Liste mit jeder Serveränderung um Duplikate
    job.retry = [];
    for (const f of job.files) {
      if (f.finished) continue;
      for (let s = 0; s < f.status.length; s++) {
        if (f.status[s] === PENDING && f.tried[s] !== 0 && this.levelFor(f.tried[s]) !== Infinity) {
          job.retry.push({ f, s });
        }
      }
    }
  }

  finishSegment(t: Task, result: number, crcError: boolean): void {
    const { job, f, s } = t;
    if (f.status[s] === DONE || f.status[s] === FAILED) return;
    f.status[s] = result;
    const b = f.nzb.segments[s].bytes;
    if (result === DONE) { f.doneBytes += b; f.segDone++; }
    else { f.failedBytes += b; f.segFailed++; }
    if (crcError) f.crcErrors++;
    this.dirty = true;
    if (f.checking && s === 0) {
      // Datei besteht nur aus diesem Artikel: ist damit ohnehin komplett – nichts mehr zu sparen
      if (f.segDone + f.segFailed === f.status.length) this.endCheck(job, f);
      else this.tryAdopt(job, f).catch((e) => { this.log('warn', `Prüfung vorhandener Datei: ${e?.message ?? e}`, job); this.endCheck(job, f); });
    }
    if (f.segDone + f.segFailed === f.status.length) this.completeFile(job, f).catch((e) => this.log('error', `Datei abschließen: ${e?.message ?? e}`, job));
  }

  // ---------------------------------------------------------------- Dateien
  partPath(job: Job, f: JobFile): string {
    return join(job.dir, `${String(f.index).padStart(4, '0')}.neobinz-part`);
  }

  async openFile(job: Job, f: JobFile): Promise<FileHandle> {
    if (f.handle) return f.handle;
    if (!f.opening) {
      const deletedError = () => Object.assign(new Error('Job wurde gelöscht'), { jobDeleted: true });
      const opening: Promise<FileHandle> = (async () => {
        // Ordner eines gelöschten Jobs nicht wieder anlegen
        const exists = await fs.stat(job.dir).then((st) => st.isDirectory(), () => false);
        if (job.deleted || f.opening !== opening) throw deletedError();
        if (!exists) await fs.mkdir(job.dir, { recursive: true });
        const p = this.partPath(job, f);
        const h = await fs.open(p, existsSync(p) ? 'r+' : 'w+');
        // Während des Öffnens gelöscht/gestoppt (closeFile)? Dann sofort schließen und nicht schreiben.
        if (job.deleted || f.opening !== opening) {
          await h.close().catch(() => {});
          throw deletedError();
        }
        f.handle = h;
        return h;
      })();
      f.opening = opening;
      opening.catch(() => { if (f.opening === opening) f.opening = null; });
    }
    return f.opening;
  }

  async closeFile(f: JobFile): Promise<void> {
    const h = f.handle;
    const opening = f.opening;
    f.handle = null;
    f.opening = null;
    if (h) await h.close().catch(() => {});
    if (opening) {
      // laufendes Öffnen abwarten und dessen Handle schließen (openFile schließt es selbst, wenn es den Wechsel bemerkt)
      const h2 = await opening.catch(() => null);
      if (h2 && h2 !== h) await h2.close().catch(() => {});
    }
  }

  async writePart(t: Task, part: YencPart): Promise<void> {
    const { job, f } = t;
    // vor dem ersten await zählen: deleteJob/stop warten auf writes == 0, bevor sie die Datei schließen
    f.writes++;
    try {
      if (job.deleted || (f.finished && f.finalName)) return;
      if (part.name && !f.yencName) f.yencName = part.name;
      if (part.fileSize > 0 && !f.fileSize) f.fileSize = part.fileSize;
      let pos = Math.max(0, (part.begin || 1) - 1);
      if (!part.begin && part.part && part.part > 1) {
        // ohne =ypart: Position aus Segmentgrößen schätzen
        pos = (part.part - 1) * part.data.length;
      }
      if (f.fileSize && pos + part.data.length > f.fileSize) {
        throw Object.assign(new Error('Teil liegt außerhalb der Dateigröße'), { decode: true });
      }
      const h = await this.openFile(job, f);
      await h.write(part.data, 0, part.data.length, pos);
    } finally {
      f.writes--;
    }
  }

  chooseName(f: JobFile): string {
    const looksObfuscated = (n: string) => /^[0-9a-f]{16,}$/i.test(n.replace(/\.[^.]*$/, '')) || !/\.[A-Za-z0-9]{1,6}$/.test(n);
    const cands = [f.subjectName, f.yencName].filter((x): x is string => !!x);
    const good = cands.find((n) => !looksObfuscated(n)) ?? cands[0];
    return sanitizeFilename(good ?? `datei${f.index}`, `datei${f.index}`);
  }

  async completeFile(job: Job, f: JobFile): Promise<void> {
    if (f.finished) return;
    f.finished = true;
    while (f.writes > 0) await sleep(5);
    if (job.deleted) { await this.closeFile(f); return; }
    const part = this.partPath(job, f);
    if (f.segDone === 0) {
      await this.closeFile(f);
      await fs.rm(part, { force: true });
      this.log('warn', `${f.subjectName ?? 'Datei'}: keine Artikel verfügbar`, job);
    } else {
      const wanted = this.chooseName(f);
      try {
        if (f.fileSize) {
          if (f.handle) await f.handle.truncate(f.fileSize);
          else if ((await fs.stat(part)).size !== f.fileSize) await fs.truncate(part, f.fileSize);
        }
        await this.closeFile(f);
        const name = await uniqueName(job.dir, wanted);
        await fs.rename(part, join(job.dir, name));
        f.finalName = name;
        f.completeError = null;
        f.completeTries = 0;
      } catch (e: any) {
        // Segmente bleiben DONE; mit Backoff neu versuchen, nach dem letzten Fehlversuch als Fehler abschließen
        await this.closeFile(f);
        const msg = errMsg(e);
        f.completeTries++;
        if (f.completeTries > COMPLETE_RETRIES) {
          f.completeError = msg;
          f.completeTries = 0;
          this.dirty = true;
          this.log('error', `${wanted}: konnte nicht fertiggestellt werden: ${msg}`, job);
          this.checkJobProgress(job);
          return;
        }
        f.finished = false;
        const wait = completeRetryDelay(f.completeTries);
        if (f.completeTries === 1) this.log('warn', `${wanted}: konnte nicht fertiggestellt werden: ${msg} – neuer Versuch in ${Math.max(1, Math.floor(wait / 1000))} s`, job);
        this.dirty = true;
        const t = setTimeout(() => {
          if (!this.running || job.deleted || !this.jobs.includes(job)) return;
          this.completeFile(job, f).catch((err) => this.log('error', `Datei abschließen: ${errMsg(err)}`, job));
        }, wait);
        t.unref?.();
        return;
      }
      if (f.segFailed > 0) this.log('warn', `${f.finalName}: ${f.segFailed} von ${f.status.length} Artikeln fehlen`, job);
    }
    this.dirty = true;
    if (f.isPar2 && !f.isRecovery) await this.onIndexDone(job);
    this.checkJobProgress(job);
  }

  /** Datei gilt als fertig: abgeschlossen und umbenannt (bzw. ohne Artikel oder endgültig gescheitert). */
  fileDone(f: JobFile): boolean {
    return f.finished && (f.finalName !== null || f.segDone === 0 || f.completeError !== null);
  }

  checkJobProgress(job: Job): void {
    const main = job.files.filter((f) => !f.held && !f.skipped);
    if (!main.every((f) => this.fileDone(f))) return;
    const held = job.files.filter((f) => f.held);
    const damaged = job.files.some((f) => f.segFailed > 0 || f.crcErrors > 0);
    if (held.length && damaged && this.cfg.post.par2) {
      this.unholdRecovery(job, 'Artikel fehlen – lade Reparaturdaten (par2)');
      return;
    }
    for (const f of held) { f.held = false; f.skipped = true; }
    if (held.length) this.log('info', `Reparaturdaten nicht nötig – ${held.length} par2-Dateien übersprungen`, job);
    this.enqueuePost(job);
  }

  unholdRecovery(job: Job, reason: string): void {
    const files = job.files.filter((f) => (f.held || f.skipped) && !f.finished);
    if (!files.length) return;
    for (const f of files) { f.held = false; f.skipped = false; f.cursor = 0; }
    job.recoveryUnheld = true;
    job.status = 'queued';
    this.log('info', `${reason} (${files.length} Dateien)`, job);
    this.dirty = true;
    this.wake();
  }

  isComplete(job: Job): boolean {
    return job.files.every((f) => f.finished || f.skipped);
  }

  isPostStatus(s: JobStatus): boolean {
    return s === 'verifying' || s === 'repairing' || s === 'extracting' || s === 'postprocessing';
  }

  // ---------------------------------------------------------------- Nachbearbeitung
  enqueuePost(job: Job): void {
    // nur einmal: übernommene Dateien und par2-Index können fast gleichzeitig „fertig“ melden
    if (job.postQueued || job.deleted || !this.jobs.includes(job)) return;
    job.postQueued = true;
    job.status = 'postprocessing';
    job.message = 'Wartet auf Nachbearbeitung';
    this.postQueue.push(job);
    this.runPostQueue().catch((e) => this.log('error', `Nachbearbeitung: ${e?.message ?? e}`));
  }

  async runPostQueue(): Promise<void> {
    if (this.postRunning) return;
    this.postRunning = true;
    try {
      while (this.postQueue.length) {
        const job = this.postQueue.shift()!;
        if (job.deleted) continue;
        await this.postProcess(job);
      }
    } finally {
      this.postRunning = false;
    }
  }

  async postProcess(job: Job): Promise<void> {
    const target = await uniqueDir(this.cfg.completeDir, sanitizeFilename(job.name, 'download'));
    job.message = null;
    const stageMap: Record<PostStage, JobStatus> = {
      deobfuscate: 'postprocessing', verify: 'verifying', repair: 'repairing',
      extract: 'extracting', cleanup: 'postprocessing', script: 'postprocessing',
    };
    let result;
    try {
      await fs.mkdir(job.dir, { recursive: true });
      result = await runPostProcess(
        { id: job.id, name: job.name, dir: job.dir, targetDir: target, password: job.password,
          verifiedFiles: job.files.filter((f) => f.md5ok && f.finalName).map((f) => f.finalName!),
          unfinishedFiles: job.files.some((f) => !!f.completeError),
          missingArticles: job.files.some((f) => f.segFailed > 0 || f.crcErrors > 0) },
        this.cfg.post, this.tools,
        (m) => this.log('info', m, job),
        (s) => { job.status = stageMap[s] ?? 'postprocessing'; job.postPct = null; job.postDetail = null; },
        (p, d) => { job.postPct = p === null ? null : Math.round(p * 10) / 10; if (d !== undefined) job.postDetail = d; },
      );
    } catch (e: any) {
      result = { ok: false, message: `Nachbearbeitung abgebrochen: ${e?.message ?? e}`, finalDir: job.dir, renamed: [], repaired: false, par2Verified: false, extracted: [] };
    }
    // Reparatur fehlgeschlagen, aber übersprungene Reparaturdaten vorhanden → nachladen und erneut versuchen
    if (!result.ok && !job.postRetried && job.files.some((f) => f.skipped)) {
      job.postRetried = true;
      job.postQueued = false; // nach dem Nachladen darf die Nachbearbeitung erneut laufen
      this.unholdRecovery(job, `${result.message} – lade Reparaturdaten nach`);
      return;
    }
    const failedSegs = job.files.reduce((a, f) => a + f.segFailed, 0);
    const crcErrors = job.files.reduce((a, f) => a + f.crcErrors, 0);
    const size = job.files.reduce((a, f) => a + (f.skipped ? 0 : f.totalBytes), 0);
    // Fehlende/fehlerhafte Artikel ohne erfolgreiche par2-Prüfung: nicht als „Fertig“ melden
    const incomplete = failedSegs + crcErrors > 0 && result.ok && !result.par2Verified;
    // Dateien, die nicht fertiggestellt werden konnten (truncate/rename endgültig gescheitert)
    const hints = job.files.filter((f) => f.completeError).map((f) => `${this.chooseName(f)}: konnte nicht fertiggestellt werden: ${f.completeError}`);
    let message = result.message;
    if (failedSegs && result.ok && result.repaired) message += ` (${failedSegs} fehlende Artikel repariert)`;
    if (incomplete) message += ` – unvollständig: ${failedSegs + crcErrors} Artikel fehlen bzw. fehlerhaft, keine par2-Prüfung möglich`;
    if (hints.length) message += ` – ${hints.join('; ')}`;
    const success = result.ok && !incomplete && !hints.length;
    const entry: HistoryView = {
      id: job.id,
      name: job.name,
      status: success ? 'done' : 'failed',
      sizeBytes: size,
      completedAt: Date.now(),
      durationSec: Math.round((Date.now() - (job.started ?? job.added)) / 1000),
      path: result.finalDir,
      message,
      log: job.log.slice(-100),
    };
    this.log(success ? 'info' : 'error', success ? `Fertig: ${result.message}` : `Fehlgeschlagen: ${message}`, job);
    this.history.unshift(entry);
    if (this.history.length > 500) this.history.length = 500;
    addJob(this.stats, success);
    this.statsDirty = true;
    this.jobs = this.jobs.filter((j) => j !== job);
    this.markWatchJobDone(job.id);
    if (success) {
      // nur Ordner aufräumen, aus denen tatsächlich per MD5 übernommen wurde
      const key = (d: string) => resolve(d).toLowerCase();
      job.adoptDirs = job.adoptDirs.filter((d) => job.adoptedFrom.has(key(d)));
      if (this.cfg.post.cleanupAll) await this.cleanupEarlierAttempts(job, result.finalDir ?? null);
      else await this.cleanupAdoptLeftovers(job);
      await removeIfEmpty(job.dir);
      await fs.rm(join(dataDir(), 'nzb', `${job.id}.nzb`), { force: true }).catch(() => {});
    }
    this.dirty = true;
    await this.saveNow();
    this.emit('change');
  }

  // ---------------------------------------------------------------- Jobs hinzufügen
  async addNzb(xml: string, fileName: string, opts: { password?: string | null; category?: string | null; name?: string | null; paused?: boolean } = {}, receipt?: WatchReceipt): Promise<string> {
    const doc = parseNzb(xml);
    if (!doc.files.length) throw new Error('Die NZB enthält keine Dateien');
    let base = basename(fileName || 'download').replace(/\.nzb$/i, '');
    let password = opts.password ?? null;
    const m = base.match(/\{\{(.+?)\}\}/);
    if (m) { password = password ?? m[1]; base = base.replace(m[0], '').trim(); }
    password = password ?? doc.meta.password?.[0] ?? null;
    const name = sanitizeFilename(opts.name || doc.meta.title?.[0] || base || 'download', 'download');
    const jid = newId();
    const job = this.buildJob(jid, name, doc, {
      password, category: opts.category ?? doc.meta.category?.[0] ?? null,
      added: Date.now(), paused: !!opts.paused,
    });
    // dauerhaft schreiben, bevor eine Quittung gespeichert werden kann (sonst Auftrag weg, Quelle archiviert)
    await writeFileDurable(join(dataDir(), 'nzb', `${jid}.nzb`), serializeNzb(doc));
    await this.startAdoptCheck(job);
    this.jobs.push(job);
    if (receipt) { this.watchPending.push({ path: receipt.path, size: receipt.size, mtime: receipt.mtime, jobId: jid }); this.watchRev++; }
    else await this.evaluateSpace().catch(() => { job.spaceChecked = true; });
    const total = job.files.reduce((a, f) => a + f.totalBytes, 0);
    this.log('info', `Hinzugefügt: ${job.files.length} Dateien, ${formatBytes(total)}${password ? ', mit Passwort' : ''}`, job);
    this.dirty = true;
    this.wake();
    this.emit('change');
    return jid;
  }

  async addUrl(url: string, name?: string): Promise<string> {
    let u: URL;
    try { u = new URL(url); } catch { throw new Error('Ungültige URL'); }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('Nur http/https-Links werden unterstützt');
    // Fehlermeldungen ohne URL: sie kann Indexer-Schlüssel enthalten (apikey=…)
    const fail = (e: any) => {
      const why = e?.name === 'TimeoutError' ? 'Zeitüberschreitung' : String(e?.cause?.code ?? 'Netzwerkfehler');
      return new Error(`Download der NZB fehlgeschlagen: ${why}`);
    };
    let res: Response;
    try {
      res = await fetch(u, { signal: AbortSignal.timeout(60_000), redirect: 'follow' });
    } catch (e) {
      throw fail(e);
    }
    if (!res.ok) throw new Error(`Download der NZB fehlgeschlagen: HTTP ${res.status}`);
    const len = Number(res.headers.get('content-length') || 0);
    if (len > 200 * 1024 * 1024) throw new Error('NZB ist zu groß');
    let text: string;
    try {
      text = await res.text();
    } catch (e) {
      throw fail(e);
    }
    let fname = name;
    const cd = res.headers.get('content-disposition');
    const cm = cd?.match(/filename\*?=(?:UTF-8'')?"?([^";]+)"?/i);
    if (!fname && cm) fname = decodeURIComponent(cm[1]);
    if (!fname) fname = decodeURIComponent(u.pathname.split('/').pop() || 'download.nzb');
    return this.addNzb(text, fname);
  }

  buildJob(jid: string, name: string, doc: NzbDocument, o: { password: string | null; category: string | null; added: number; paused: boolean }): Job {
    const files: JobFile[] = doc.files.map((nf, index) => {
      const n = nf.segments.length;
      const subjectName = filenameFromSubject(nf.subject);
      const lower = (subjectName ?? '').toLowerCase();
      const isPar2 = lower.endsWith('.par2');
      const isRecovery = isPar2 && /\.vol\d+[+-]\d+\.par2$/.test(lower);
      return {
        index, nzb: nf, subjectName, yencName: null, fileSize: null,
        status: new Uint8Array(n), tried: new Uint32Array(n), softErrors: new Uint8Array(n),
        cursor: 0, doneBytes: 0, failedBytes: 0, segDone: 0, segFailed: 0, crcErrors: 0,
        totalBytes: nf.segments.reduce((a, s) => a + s.bytes, 0),
        isPar2, isRecovery, held: false, skipped: false, finished: false, finalName: null,
        completeError: null, completeTries: 0, handle: null, opening: null, writes: 0, checking: false, md5ok: false,
      };
    });
    // Reihenfolge: par2-Index zuerst (für Deobfuskierung), dann Daten, Recovery-par2 nur bei Bedarf
    files.sort((a, b) => rank(a) - rank(b) || a.index - b.index);
    const hasIndex = files.some((f) => f.isPar2 && !f.isRecovery);
    const recovery = files.filter((f) => f.isRecovery);
    if (recovery.length) {
      for (const f of recovery) f.held = true;
      if (!hasIndex) {
        // keine Index-par2 → kleinste Recovery-Datei sofort laden
        const smallest = recovery.reduce((a, b) => (b.totalBytes < a.totalBytes ? b : a));
        smallest.held = false;
      }
    }
    return {
      id: jid, name, password: o.password, category: o.category, added: o.added, started: null,
      paused: o.paused, status: 'queued', message: null,
      dir: join(this.cfg.downloadDir, `${jobDirStem(name)}.${jid}`),
      nzb: doc, files, retry: [], active: 0, deleted: false, recoveryUnheld: false, postRetried: false,
      bytesWindow: 0, speedBps: 0, log: [],
      adoptDirs: [], adoptedFrom: new Set(), par2Entries: null, existing: null, postPct: null, postDetail: null,
      spaceIgnore: false, spaceBlocked: false, spaceNote: null, spaceChecked: false,
    };
  }

  // ---------------------------------------------------------------- Steuerung
  getJob(jid: string): Job {
    const j = this.jobs.find((x) => x.id === jid);
    if (!j) throw Object.assign(new Error('Job nicht gefunden'), { status: 404 });
    return j;
  }

  setPaused(p: boolean, reason: string | null = null): void {
    this.paused = p;
    this.pauseReason = p ? reason : null;
    this.dirty = true; // Pause gehört zum gespeicherten Zustand (queue.json)
    this.log('info', p ? `Downloads pausiert${reason ? `: ${reason}` : ''}` : 'Downloads fortgesetzt');
    this.wake();
    this.emit('change');
  }

  setSpeedLimit(bps: number): void {
    this.cfg.speedLimitBps = Math.max(0, Math.round(bps));
    this.bucket.setRate(this.cfg.speedLimitBps);
    this.emit('config');
  }

  pauseJob(jid: string, p: boolean): void {
    const j = this.getJob(jid);
    j.paused = p;
    if (!p) j.spaceChecked = false; // vor dem Weiterladen erst den Platz prüfen
    this.recheckSpace();
    if (!this.isPostStatus(j.status)) j.status = p ? 'paused' : 'queued';
    this.dirty = true;
    this.wake();
  }

  moveJob(jid: string, index: number): void {
    const j = this.getJob(jid);
    this.jobs = this.jobs.filter((x) => x !== j);
    this.jobs.splice(Math.max(0, Math.min(this.jobs.length, Math.round(index))), 0, j);
    this.dirty = true;
    this.recheckSpace();
  }

  updateJob(jid: string, p: { name?: string; password?: string | null; category?: string | null }): void {
    const j = this.getJob(jid);
    if (typeof p.name === 'string' && p.name.trim()) j.name = sanitizeFilename(p.name.trim(), j.name);
    if (p.password !== undefined) j.password = p.password ? String(p.password) : null;
    if (p.category !== undefined) j.category = p.category ? String(p.category) : null;
    this.dirty = true;
  }

  async deleteJob(jid: string, deleteFiles: boolean): Promise<void> {
    const j = this.getJob(jid);
    j.deleted = true;
    this.jobs = this.jobs.filter((x) => x !== j);
    this.markWatchJobDone(j.id);
    this.postQueue = this.postQueue.filter((x) => x !== j);
    for (const f of j.files) { while (f.writes > 0) await sleep(5); await this.closeFile(f); }
    if (deleteFiles) await fs.rm(j.dir, { recursive: true, force: true }).catch(() => {});
    await fs.rm(join(dataDir(), 'nzb', `${j.id}.nzb`), { force: true }).catch(() => {});
    this.log('info', `Gelöscht${deleteFiles ? ' (inkl. Dateien)' : ''}`, j);
    this.dirty = true;
    this.recheckSpace();
    await this.saveNow();
  }

  exportNzb(jid: string): { name: string; xml: string } {
    const j = this.getJob(jid);
    const doc: NzbDocument = { meta: { ...j.nzb.meta }, files: j.nzb.files };
    doc.meta.title = [j.name];
    if (j.password) doc.meta.password = [j.password];
    return { name: `${j.name}.nzb`, xml: serializeNzb(doc) };
  }

  async retryHistory(hid: string): Promise<string> {
    const h = this.history.find((x) => x.id === hid);
    if (!h) throw Object.assign(new Error('Eintrag nicht gefunden'), { status: 404 });
    const p = join(dataDir(), 'nzb', `${hid}.nzb`);
    if (!existsSync(p)) throw new Error('Die NZB dieses Eintrags ist nicht mehr vorhanden');
    const xml = await fs.readFile(p, 'utf8');
    this.history = this.history.filter((x) => x !== h);
    const nid = await this.addNzb(xml, `${h.name}.nzb`, { name: h.name });
    await fs.rm(p, { force: true }).catch(() => {});
    return nid;
  }

  getStats(): StatsView {
    return statsView(this.stats);
  }

  /** Importierte Statistik übernehmen (je Monat der größere Wert). */
  importStats(s: Stats): void {
    this.stats = mergeStats(this.stats, s);
    this.statsDirty = true;
    this.dirty = true;
    this.scheduleSave();
  }

  deleteHistory(hid: string | null): void {
    const removed = hid ? this.history.filter((x) => x.id === hid) : this.history;
    for (const h of removed) fs.rm(join(dataDir(), 'nzb', `${h.id}.nzb`), { force: true }).catch(() => {});
    this.history = hid ? this.history.filter((x) => x.id !== hid) : [];
    this.dirty = true;
  }

  // ---------------------------------------------------------------- Takt
  tick(): void {
    this.expireDown();
    this.speedBps = this.bytesWindow;
    if (this.bytesWindow > 0) {
      addBytes(this.stats, this.bytesWindow);
      this.statsDirty = true;
      if (Date.now() - this.statsSavedAt >= STATS_SAVE_MS) this.dirty = true;
    }
    this.bytesWindow = 0;
    for (const j of this.jobs) {
      j.speedBps = j.bytesWindow;
      j.bytesWindow = 0;
      if (j.status === 'downloading' && j.active === 0) j.status = 'queued'; // claim() setzt es wieder
    }
    if (this.dirty) this.scheduleSave();
    this.emit('tick');
  }

  async checkDisk(): Promise<void> {
    const min = this.cfg.minFreeSpaceMB * 1024 * 1024;
    try {
      const st = await fs.statfs(this.cfg.downloadDir);
      this.diskFree = st.bavail * st.bsize;
      if (min > 0 && this.diskFree < min && !this.paused) {
        this.setPaused(true, `Wenig freier Speicher (${formatBytes(this.diskFree)})`);
      } else if (this.paused && this.pauseReason?.startsWith('Wenig freier Speicher') && this.diskFree > min * 1.2) {
        this.setPaused(false);
      }
    } catch { /* Laufwerk nicht lesbar – Vorabprüfung entscheidet unten */ }
    try {
      await this.evaluateSpace(min);
    } catch {
      // Prüfung nicht möglich: Downloads nicht blockieren
      for (const j of this.jobs) j.spaceChecked = true;
      this.wake();
    }
  }

  /** Vorabprüfung: Reicht der Speicher für die Jobs in der Warteschlange (inkl. Entpacken)? */
  async evaluateSpace(reserve = this.cfg.minFreeSpaceMB * 1024 * 1024): Promise<void> {
    const snapshot = [...this.jobs];
    const markChecked = () => { for (const j of snapshot) j.spaceChecked = true; this.wake(); };
    const [dl, comp] = await Promise.all([volumeInfo(this.cfg.downloadDir), volumeInfo(this.cfg.completeDir)]);
    if (!dl) { markChecked(); return; }
    const jobs = snapshot.filter((j) => !j.paused && !j.deleted && !this.isPostStatus(j.status) && j.status !== 'done' && j.status !== 'failed');
    const input: SpaceJob[] = jobs.map((j) => {
      let remaining = 0, total = 0, archiveBytes = 0;
      for (const f of j.files) {
        if (f.skipped) continue;
        if (!f.held) remaining += Math.max(0, f.totalBytes - f.doneBytes - f.failedBytes);
        if (f.isPar2) continue;
        total += f.totalBytes;
        if (looksLikeArchive(f.finalName ?? f.subjectName ?? f.yencName)) archiveBytes += f.totalBytes;
      }
      return { id: j.id, started: !!j.started, remaining, total, archiveBytes, ignore: j.spaceIgnore };
    });
    const verdicts = new Map(planSpace({
      jobs: input, freeDownload: dl.free, freeComplete: comp?.free ?? dl.free, sameVolume: !comp || comp.dev === dl.dev,
      reserve, extract: this.cfg.post.extract, deleteArchives: this.cfg.post.deleteArchives,
    }).map((v) => [v.id, v]));
    let changed = false;
    for (const j of snapshot) {
      const v = verdicts.get(j.id);
      const block = !!v?.block;
      let note: string | null = null;
      if (v) {
        const drive = parse(v.where === 'download' ? this.cfg.downloadDir : this.cfg.completeDir).root || (v.where === 'download' ? this.cfg.downloadDir : this.cfg.completeDir);
        const amounts = `benötigt ca. ${formatBytes(v.need)}, frei ${formatBytes(v.free)} auf ${drive}`;
        note = v.extractOnly
          ? `Speicher reicht zum Laden, aber vermutlich nicht zum Entpacken (${amounts})`
          : `Nicht genug Speicherplatz (${amounts}${this.cfg.post.extract && v.where === 'download' ? ', inkl. Entpacken' : ''})`;
      }
      if (block && !j.spaceBlocked) this.log('warn', `${note} – Download startet, sobald genug Platz frei ist`, j);
      else if (!block && j.spaceBlocked) this.log('info', 'Genug Speicherplatz frei – Download geht weiter', j);
      else if (note && !block && note !== j.spaceNote && !j.spaceNote) this.log('warn', note, j);
      if (block !== j.spaceBlocked || note !== j.spaceNote) changed = true;
      j.spaceBlocked = block;
      j.spaceNote = note;
    }
    markChecked();
    if (changed) this.emit('change');
  }

  /** „Trotzdem laden“: Platzwarnung für diesen Job übergehen. */
  ignoreSpace(jid: string): void {
    const j = this.getJob(jid);
    j.spaceIgnore = true;
    j.spaceBlocked = false;
    this.log('warn', 'Speicherwarnung übergangen – lade trotzdem', j);
    this.dirty = true;
    this.wake();
    this.emit('change');
  }

  /** Nach Änderungen an der Warteschlange den Platz neu bewerten (gebündelt). */
  private spaceTimer: NodeJS.Timeout | null = null;
  recheckSpace(): void {
    if (this.spaceTimer) return;
    this.spaceTimer = setTimeout(() => { this.spaceTimer = null; this.evaluateSpace().catch(() => {}); }, 300);
  }

  /**
   * Überwachter Ordner: jede NZB genau einmal übernehmen. Zuerst `x.nzb` → `x.nzb.wird-hinzugefuegt`
   * umbenennen (gelingt das nicht: nicht importieren), dann importieren und als `.hinzugefuegt`
   * bzw. `.fehler` markieren. Reste `.wird-hinzugefuegt` eines Absturzes werden beim Start einmal importiert.
   */
  private watchScanning = false;
  async scanWatchDir(): Promise<void> {
    if (this.watchScanning) return; // ein Durchgang zur Zeit
    this.watchScanning = true;
    try {
      await this.scanWatchDirOnce();
    } finally {
      await this.removeEmptyImportDir();
      this.watchScanning = false;
    }
  }

  /** `.neobinz-import` am Ende eines Durchgangs entfernen, wenn leer (nur rmdir, nie rekursiv, nie über Symlinks). */
  private async removeEmptyImportDir(): Promise<void> {
    const dir = this.cfg.watchDir;
    if (!dir) return;
    const long = join(dir, '.neobinz-import');
    const st = await fs.lstat(long).catch(() => null);
    if (st?.isDirectory()) await fs.rmdir(long).catch(() => {});
  }

  private async scanWatchDirOnce(): Promise<void> {
    const dir = this.cfg.watchDir;
    if (!dir || !existsSync(dir)) return;
    const scanAt = Date.now();
    const entries = await fs.readdir(dir, { withFileTypes: true });
    const long = join(dir, '.neobinz-import');
    const added: string[] = []; // in diesem Durchgang angelegte Aufträge (für die gebündelte Platzprüfung)
    const note = (jid: string | null) => { if (jid) added.push(jid); };
    if (!this.watchStartupDone) {
      this.watchStartupDone = true;
      // Reste abgebrochener Kopien (`….neobinz-tmp`, auch `.<12 hex>.neobinz-tmp`): nur Dateien, nicht rekursiv
      for (const e of entries) {
        if (e.isFile() && e.name.endsWith('.neobinz-tmp')) await fs.unlink(join(dir, e.name)).catch(() => {});
      }
      const done = await this.tidyWatchImported(dir, long);
      if (await fs.lstat(long).then(st => st.isDirectory(), () => false)) {
        let inner: import('node:fs').Dirent[] | null = null;
        try { inner = await fs.readdir(long, { withFileTypes: true }); } catch {
          // nicht lesbar: keine spätere „Auftrag fehlte“-Meldung für Markierungen dort
          this.watchLost = this.watchLost.filter((x) => resolve(dirname(x.path)) !== resolve(long));
        }
        for (const e of inner ?? []) {
          if (e.isFile() && /\.nzb$/i.test(e.name)) note(await this.importWatched(join(long, e.name), join(dir, e.name), e.name, done, true));
        }
      }
      for (const e of entries) {
        if (!e.isFile() || !/\.nzb\.wird-hinzugefuegt$/i.test(e.name)) continue;
        const base = e.name.slice(0, -'.wird-hinzugefuegt'.length);
        // schon übernommen, ließ sich nur nicht umbenennen (Eintrag mit gleichem Pfad): importWatched prüft `done`
        note(await this.importWatched(join(dir, e.name), join(dir, base), base, done, true));
      }
      this.watchLost = [];
    }
    // neu aufgetauchte NZB (gegenüber dem letzten Durchgang) oder neu übernommene Datei: Abstand zurück auf 5 s
    let fresh = false;
    const seen = new Set<string>();
    let indexed: Set<string> | null = null; // Pfade in watch-imported.json, erst bei der ersten neuen Datei gelesen
    for (const e of entries) {
      if (!e.isFile() || !/\.nzb$/i.test(e.name)) continue;
      seen.add(e.name);
      if (!this.watchSeen.has(e.name)) fresh = true;
      const p = join(dir, e.name);
      const claimed = Buffer.byteLength(e.name) > 237 ? join(long, e.name) : `${p}.wird-hinzugefuegt`;
      try {
        const st = await fs.stat(p);
        if (Date.now() - st.mtimeMs < 2000) continue; // wird evtl. noch geschrieben
      } catch { continue; } // inzwischen weg
      try {
        if (dirname(claimed) === long) {
          const pre = await fs.lstat(long).catch(() => null);
          if (pre && !pre.isDirectory()) throw new Error('Importordner nicht verfügbar');
          if (!pre) await fs.mkdir(long).catch((e: any) => { if (e?.code !== 'EEXIST') throw e; });
          if (!(await fs.lstat(long)).isDirectory()) throw new Error('Importordner nicht verfügbar');
        }
        if (await pathExists(claimed)) {
          if (!(await this.clearOldMarker(claimed, p, e.name))) continue;
        } else {
          indexed ??= new Set((await this.loadWatchImported()).map((x) => x.path));
          await this.forgetOldMarker(claimed, p, indexed.has(claimed));
        }
        await fs.rename(p, claimed);
      } catch (err: any) {
        if (err?.code === 'ENOENT') continue; // inzwischen entfernt
        if (!this.watchWarned.has(p)) {
          this.watchWarned.add(p);
          this.log('warn', `Überwachter Ordner: ${e.name}: kann nicht umbenannt werden (${errMsg(err)}) – NZB wird nicht übernommen`);
        }
        continue;
      }
      this.watchWarned.delete(p);
      this.watchWarned.delete(claimed);
      fresh = true;
      note(await this.importWatched(claimed, p, e.name));
    }
    this.watchSeen = seen;
    if (added.length) {
      // eine Platzprüfung für alle neuen Aufträge dieses Durchgangs, auch wenn danach nicht gespeichert werden kann
      const fresh = this.jobs.filter((j) => added.includes(j.id));
      await this.evaluateSpace().catch(() => { for (const j of fresh) j.spaceChecked = true; this.wake(); });
      if (testFast()) this.log('info', `Testmodus: gebündelte Platzprüfung für ${added.length} Aufträge aus dem überwachten Ordner`);
    }
    if (!this.watchPending.length) { this.watchRetryMs = 0; this.watchRetryAt = 0; return; }
    // Offene Quittungen ohne Fortschritt: erneutes Archivieren und Schreiben mit wachsendem Abstand (5 s … 60 s).
    // Neue NZBs wurden oben im normalen Takt übernommen; eine neue Datei setzt den Abstand zurück.
    if (fresh) { this.watchRetryMs = 0; this.watchRetryAt = 0; }
    else if (scanAt + WATCH_RETRY_SLACK_MS < this.watchRetryAt) return;
    // Speicher-Backoff aktiv: nicht selbst speichern; archiviert wird nach dem nächsten erfolgreichen Speichern
    if (this.saveFailures > 0 && Date.now() < this.saveRetryAt) return;
    // Auftrag und Quittung müssen im selben gespeicherten Stand stehen; unverändert wird nicht neu geschrieben
    if (this.watchSavedRev !== this.watchRev && !(await this.saveNow())) return;
    const pending = [...this.watchPending];
    const fallback = new Map<string, WatchReceipt>();
    const retry = new Set<string>();
    for (const id of pending) {
      const claimed = id.path;
      const name = basename(claimed);
      const base = watchOrigName(dir, long, claimed);
      if (base === null) continue;
      const st = await markerState(claimed, dir, long);
      // nicht abfragbar (EACCES, EIO, Netzlaufwerk, leerer Ordner): Quittung behalten und später erneut versuchen
      if (st === 'unknown') { retry.add(claimed); continue; }
      if (st === 'missing') {
        // Quittung aus dem letzten Lauf, und genau diese Datei liegt wieder als x.nzb da: nur das Umbenennen ging
        // verloren (Stromausfall). Quittung behalten, bis ein Durchgang die Datei wieder markiert (kein zweiter Import).
        const orig = this.watchRestored.has(id) ? await fileId(join(dir, base)).catch(() => null) : null;
        if (orig?.isFile && orig.size === id.size && orig.mtime === id.mtime) retry.add(claimed);
        continue; // sonst Markierung wirklich weg: Quittung ohne Meldung entfernen
      }
      if (st.size !== id.size || st.mtime !== id.mtime) {
        // eine neuere Quittung für genau diese Datei (Neustart nach Absturz) erledigt das Archivieren
        if (pending.some((o) => o !== id && o.path === claimed && o.size === st.size && o.mtime === st.mtime)) continue;
        // verändert (z. B. Sync-Programm): nicht archivieren, aber als übernommen merken → kein zweiter Import
        fallback.set(claimed, { path: claimed, size: st.size, mtime: st.mtime });
        if (!this.watchWarned.has(claimed)) {
          this.watchWarned.add(claimed);
          this.log('warn', `Überwachter Ordner: ${base}: wurde während der Übernahme verändert – bleibt als ${name} liegen`);
        }
        continue;
      }
      try {
        await archiveWatch(claimed, join(dir, base), 'hinzugefuegt', this.watchRestored.has(id));
      } catch (err) {
        fallback.set(claimed, { path: claimed, size: st.size, mtime: st.mtime });
        if (!this.watchWarned.has(claimed)) {
          this.watchWarned.add(claimed);
          this.log('warn', `Überwachter Ordner: ${base}: übernommen, aber nicht umbenannt (${errMsg(err)}) – bleibt als ${name} liegen`);
        }
      }
    }
    // Nur eine atomare Aktualisierung je Durchgang. Offene Nachweise nie nach Anzahl verdrängen.
    if (fallback.size) {
      const index = join(dataDir(), 'watch-imported.json');
      try {
        const old = await this.loadWatchImported();
        // nur schreiben, wenn sich der Inhalt ändert
        const same = (x: WatchReceipt) => old.some((o) => o.path === x.path && o.size === x.size && o.mtime === x.mtime);
        if (![...fallback.values()].every(same)) await writeJsonAtomic(index, [...old.filter(x => !fallback.has(x.path)), ...fallback.values()]);
        this.watchWarned.delete(index);
      } catch (err) {
        for (const path of fallback.keys()) retry.add(path);
        if (!this.watchWarned.has(index)) {
          this.watchWarned.add(index);
          this.log('warn', `Überwachter Ordner: watch-imported.json nicht gespeichert (${errMsg(err)}) – Quittungen bleiben in queue.json.`);
        }
      }
    }
    const completed = new Set(pending.filter(x => !retry.has(x.path)));
    if (completed.size) {
      this.watchPending = this.watchPending.filter(x => !completed.has(x));
      for (const x of completed) this.watchRestored.delete(x);
      this.watchRev++;
      this.dirty = true;
    }
    // Rest bleibt offen und nichts wurde erledigt: Abstand verdoppeln; bei Fortschritt wieder 5 s
    if (retry.size && !completed.size) {
      this.watchRetryMs = nextWatchRetryMs(this.watchRetryMs);
      this.watchRetryAt = scanAt + this.watchRetryMs;
    } else { this.watchRetryMs = 0; this.watchRetryAt = 0; }
  }

  /**
   * Einmal je Start: watch-imported.json aufräumen und liegen gebliebene Markierungen doch noch archivieren.
   * Markierung wirklich weg → Eintrag entfernen; nicht abfragbar → behalten; unverändert → einmal archivieren
   * (gelingt es, Eintrag entfernen); verändert → Eintrag bleibt, nichts wird archiviert (sonst käme die Markierung
   * beim nächsten Start erneut). Einträge, die nicht zu diesem Ordner gehören, bleiben unverändert.
   * Das Archiv liegt sicher (Ordner-fsync in `archiveWatch`), bevor die Liste neu geschrieben wird.
   */
  private async tidyWatchImported(dir: string, long: string): Promise<WatchReceipt[]> {
    const list = await this.loadWatchImported();
    const keep: WatchReceipt[] = [];
    for (const x of list) {
      const base = watchOrigName(dir, long, x.path);
      if (base === null) { keep.push(x); continue; }
      const st = await markerState(x.path, dir, long);
      if (st === 'missing') continue;
      if (st === 'unknown' || st.size !== x.size || st.mtime !== x.mtime) { keep.push(x); continue; }
      try {
        await archiveWatch(x.path, join(dir, base), 'hinzugefuegt', true);
      } catch (err) {
        keep.push(x);
        if (!this.watchWarned.has(x.path)) {
          this.watchWarned.add(x.path);
          this.log('warn', `Überwachter Ordner: ${base}: übernommen, aber nicht umbenannt (${errMsg(err)}) – bleibt als ${basename(x.path)} liegen`);
        }
      }
    }
    if (keep.length !== list.length) {
      // scheitert das Schreiben, räumt der nächste Start auf (die Markierungen sind dann weg)
      await writeJsonAtomic(join(dataDir(), 'watch-imported.json'), keep).catch(() => {});
    }
    return keep;
  }

  /** Auftrag verlässt die Warteschlange (fertig, fehlgeschlagen, gelöscht): offene Quittungen merken sich das (`jobDone`). */
  private markWatchJobDone(jid: string): void {
    for (const r of this.watchPending) {
      if (r.jobId === jid && !r.jobDone) { r.jobDone = true; this.watchRev++; this.dirty = true; }
    }
  }

  /**
   * Eine neue `x.nzb` trifft auf eine vorhandene Markierung. `true`: Markierung ist weg, die neue Datei
   * kann übernommen werden; `false`: in diesem Durchgang überspringen.
   */
  private async clearOldMarker(claimed: string, p: string, name: string): Promise<boolean> {
    // a) gehört zur laufenden Übernahme: der nächste Durchgang nimmt die neue Datei
    if (this.watchPending.some((x) => x.path === claimed)) return false;
    // b) schon übernommen (watch-imported.json): wegarchivieren, dann die neue Datei normal übernehmen
    const st = await fileId(claimed).catch(() => null); // nicht abfragbar: weiter mit c)
    if (st?.isFile && (await this.loadWatchImported()).some((x) => x.path === claimed && x.size === st.size && x.mtime === st.mtime)) {
      try {
        await archiveWatch(claimed, p, 'hinzugefuegt', true);
        await this.removeWatchImported(claimed);
        return true;
      } catch { /* weiter mit c) */ }
    }
    // c) sonst: einmal warnen; die Markierung wird beim nächsten Start wiederhergestellt
    if (!this.watchWarned.has(p)) {
      this.watchWarned.add(p);
      this.log('warn', `Überwachter Ordner: ${name}: frühere Übernahme liegt noch als ${basename(claimed)} – neue Datei wird übersprungen`);
    }
    return false;
  }

  /**
   * Vor dem Markieren einer neuen `x.nzb`, wenn am Zielpfad keine Markierung liegt: einen veralteten Nachweis und
   * veraltete Quittungen für diesen Pfad entfernen. Sonst gälte die neue Datei nach einem Absturz zwischen Umbenennen
   * und Speichern als schon übernommen. Ausnahme: Eine Quittung aus dem letzten Lauf für genau diese Datei (Größe,
   * mtime) bleibt – dann ging nur das Umbenennen verloren (Stromausfall), der Auftrag ist schon da.
   */
  private async forgetOldMarker(claimed: string, p: string, indexed: boolean): Promise<void> {
    if (!indexed && !this.watchPending.some((x) => x.path === claimed)) return;
    if (await fileId(claimed)) return; // nicht abfragbar: wirft, die Datei wird in diesem Durchgang übersprungen
    if (indexed) await this.removeWatchImported(claimed);
    const cur = await fileId(p);
    const stale = new Set(this.watchPending.filter((x) => x.path === claimed
      && !(this.watchRestored.has(x) && cur && x.size === cur.size && x.mtime === cur.mtime)));
    if (!stale.size) return;
    this.watchPending = this.watchPending.filter((x) => !stale.has(x));
    for (const x of stale) this.watchRestored.delete(x);
    this.watchRev++;
    this.dirty = true;
    // vor dem Umbenennen sichern; klappt das nicht, bleibt nach einem Absturz die Warnung zur veränderten Markierung
    if (!(this.saveFailures > 0 && Date.now() < this.saveRetryAt)) await this.saveNow();
  }

  /**
   * Importiert eine schon als `.wird-hinzugefuegt` markierte NZB (`base` = ursprünglicher Pfad `x.nzb`).
   * Ergebnis: ID des neuen Auftrags bzw. `null` (übersprungen oder fehlerhaft). `startup`: Markierung lag schon
   * vor diesem Start da (nur aus dem Start-Durchgang gesetzt).
   */
  async importWatched(claimed: string, base: string, name: string, done: WatchReceipt[] = [], startup = false): Promise<string | null> {
    const st = await fileId(claimed).catch(() => null); // nicht abfragbar: jetzt nicht übernehmen
    if (!st?.isFile) return null;
    const id = { path: claimed, size: st.size, mtime: st.mtime };
    const matches = (x: WatchReceipt) => x.path === claimed && x.size === id.size && x.mtime === id.mtime;
    if (this.watchPending.some(matches)) return null;
    // Nur beim Start für schon vorhandene Markierungen: Quittung aus queue.json mit bekanntem Auftrag gilt schon bei
    // gleichem Pfad (verändert → B3 am Ende des Durchgangs). Eine im normalen Durchgang neu markierte Datei ist neu.
    if (startup && this.watchPending.some((x) => x.path === claimed && x.jobId !== undefined && this.watchRestored.has(x))) return null;
    // Nachweis in watch-imported.json (nur beim Start übergeben): schon übernommen. Es zählt der Pfad – auch eine
    // inzwischen veränderte Markierung wird nicht erneut übernommen, sie bleibt mit ihrem Eintrag liegen.
    const known = done.filter((x) => x.path === claimed);
    if (known.length) {
      if (!known.some(matches) && !this.watchWarned.has(claimed)) {
        this.watchWarned.add(claimed);
        this.log('warn', `Überwachter Ordner: ${name}: frühere Übernahme liegt verändert als ${basename(claimed)} – wird nicht erneut übernommen`);
      }
      return null;
    }
    if (this.watchLost.some((x) => x.path === claimed)) {
      this.watchLost = this.watchLost.filter((x) => x.path !== claimed);
      this.log('info', `Überwachter Ordner: ${name}: Auftrag fehlte nach Neustart – wird erneut übernommen`);
    }
    try {
      return await this.addNzb(await fs.readFile(claimed, 'utf8'), name, {}, id);
    } catch (err: any) {
      this.log('error', `Überwachter Ordner: ${name}: ${errMsg(err)}`);
      try {
        await archiveWatch(claimed, base, 'fehler');
      } catch (e2: any) {
        if (!this.watchWarned.has(claimed)) {
          this.watchWarned.add(claimed);
          this.log('warn', `Überwachter Ordner: ${name}: konnte nicht als .fehler abgelegt werden (${errMsg(e2)})`);
        }
      }
      return null;
    }
  }

  private async removeWatchImported(path: string): Promise<void> {
    try {
      const list = await this.loadWatchImported();
      if (!list.some((x) => x.path === path)) return;
      await writeJsonAtomic(join(dataDir(), 'watch-imported.json'), list.filter((x) => x.path !== path));
    } catch { /* Datenordner nicht schreibbar */ }
  }

  /** Liste schon übernommener `.wird-hinzugefuegt`-Dateien (watch-imported.json im Datenordner). */
  async loadWatchImported(): Promise<Array<{ path: string; size: number; mtime: number }>> {
    for (const p of [join(dataDir(), 'watch-imported.json'), join(dataDir(), 'watch-imported.json.bak')]) {
      try {
        const v = JSON.parse(await fs.readFile(p, 'utf8'));
        if (Array.isArray(v)) {
          return v.filter((x) => x && typeof x.path === 'string' && typeof x.size === 'number' && typeof x.mtime === 'number');
        }
      } catch { /* nächste */ }
    }
    return [];
  }

  // ---------------------------------------------------------------- Ansicht
  jobView(j: Job): JobView {
    let total = 0, done = 0, failed = 0;
    const files = j.files.filter((f) => !f.skipped).map((f) => {
      total += f.totalBytes; done += f.doneBytes; failed += f.failedBytes;
      return {
        name: f.finalName ?? f.subjectName ?? f.yencName ?? `Datei ${f.index + 1}`,
        totalBytes: f.totalBytes, doneBytes: f.doneBytes,
        segmentsTotal: f.status.length, segmentsDone: f.segDone, segmentsFailed: f.segFailed,
        isPar2: f.isPar2,
      };
    });
    const heldBytes = j.files.filter((f) => f.held).reduce((a, f) => a + f.totalBytes, 0);
    const effTotal = Math.max(1, total - heldBytes);
    const left = Math.max(0, effTotal - done - failed);
    let status = j.status;
    if (j.paused && !this.isPostStatus(status)) status = 'paused';
    return {
      id: j.id, name: j.name, status,
      totalBytes: effTotal, doneBytes: done, failedBytes: failed,
      progress: Math.min(1, (done + failed) / effTotal),
      speedBps: j.speedBps,
      etaSec: j.speedBps > 0 ? Math.round(left / j.speedBps) : null,
      password: j.password, category: j.category, added: j.added,
      message: j.message,
      postProgress: this.isPostStatus(j.status) ? j.postPct : null,
      postDetail: this.isPostStatus(j.status) ? j.postDetail : null,
      spaceNote: j.spaceNote,
      spaceBlocked: j.spaceBlocked,
      files,
    };
  }

  state(): StateView {
    const queue = this.jobs.map((j) => this.jobView(j));
    const left = queue.reduce((a, j) => a + (this.isPostStatus(j.status) ? 0 : Math.max(0, j.totalBytes - j.doneBytes - j.failedBytes)), 0);
    return {
      version: VERSION,
      paused: this.paused,
      speedBps: this.speedBps,
      speedLimitBps: this.cfg.speedLimitBps,
      queueBytesLeft: left,
      etaSec: this.speedBps > 0 ? Math.round(left / this.speedBps) : null,
      diskFreeBytes: this.diskFree,
      queue,
      history: this.history,
      servers: this.servers.map((s) => ({
        id: s.cfg.id, name: s.cfg.name, enabled: s.cfg.enabled,
        activeConnections: s.active, errors: s.errors, lastError: s.lastError,
      })),
      tools: this.tools,
    };
  }

  // ---------------------------------------------------------------- Vorhandene Dateien übernehmen
  // Liegen von einem früheren oder abgebrochenen Versuch schon Dateien im Download-Ordner, werden sie
  // gegen die MD5-Prüfsummen aus der par2-Indexdatei geprüft und nur bei exakter Übereinstimmung
  // übernommen. Pro Datei wird dafür nur der erste Artikel geladen (erste 16 KiB = par2-Kennung).
  private adoptBusy = new WeakSet<JobFile>();
  private adoptAgain = new WeakSet<JobFile>(); // während einer laufenden Prüfung kam neue Information

  async findAdoptDirs(job: Job, alsoUsed: string[] = []): Promise<string[]> {
    const key = (p: string) => resolve(p).toLowerCase();
    const used = new Set([...this.jobs.filter((j) => j !== job).map((j) => j.dir), ...alsoUsed].map(key));
    used.delete(key(job.dir));
    const hasFiles = async (d: string) => {
      try { return (await fs.readdir(d, { withFileTypes: true })).some((e) => e.isFile() && !e.name.endsWith('.neobinz-part')); } catch { return false; }
    };
    const out: string[] = [];
    if (await hasFiles(job.dir)) out.push(job.dir);
    let entries: import('node:fs').Dirent[] = [];
    try { entries = await fs.readdir(this.cfg.downloadDir, { withFileTypes: true }); } catch { /* fehlt */ }
    const lname = job.name.toLowerCase();
    const lstem = jobDirStem(job.name).toLowerCase(); // so heißt der Namensteil eines eigenen Job-Ordners
    for (const e of entries) {
      if (!e.isDirectory()) continue;
      const n = e.name.toLowerCase();
      const own = /^(.*)\.[0-9a-f]{12}$/.exec(n);
      if (own) {
        // NeoBinz-Ordner `<X>.<12 Hex>`: nur, wenn <X> genau der Jobname ist (nicht „Film.2023.German.<hex>“ für „Film“)
        if (own[1] !== lname && own[1] !== lstem) continue;
      } else if (n !== lname && !n.startsWith(lname + '.')) continue;
      const d = join(this.cfg.downloadDir, e.name);
      if (key(d) === key(job.dir) || used.has(key(d))) continue;
      if (await hasFiles(d)) out.push(d);
    }
    return out;
  }

  indexPending(job: Job): boolean {
    const index = job.files.filter((f) => f.isPar2 && !f.isRecovery);
    return index.length > 0 && !index.every((f) => this.fileDone(f));
  }

  addEntries(job: Job, entries: Par2FileEntry[]): void {
    const list = job.par2Entries ?? [];
    const seen = new Set(list.map((e) => e.fileId));
    for (const e of entries) if (!seen.has(e.fileId)) { seen.add(e.fileId); list.push(e); }
    job.par2Entries = list;
  }

  async startAdoptCheck(job: Job, alsoUsed: string[] = []): Promise<void> {
    job.adoptDirs = await this.findAdoptDirs(job, alsoUsed).catch(() => []);
    if (!job.adoptDirs.length) return;
    // par2-Dateien des früheren Versuchs liefern die Prüfsummen (auch bei verschleierten Namen)
    for (const c of await this.existingFiles(job)) {
      if (!(await isPar2File(c.path))) continue;
      try { this.addEntries(job, parsePar2File(c.path).files); } catch { /* defekt */ }
    }
    if (!job.par2Entries?.length && !job.files.some((f) => f.isPar2 && !f.isRecovery)) { job.adoptDirs = []; job.existing = null; return; }
    let n = 0;
    for (const f of job.files) {
      if (f.isPar2 || f.finished || f.held || f.skipped || f.segDone > 0 || f.segFailed > 0) continue;
      f.checking = true;
      n++;
    }
    if (n) {
      job.checkTotal = n;
      this.checkMessage(job);
      this.log('info', `Vorhandene Dateien gefunden (${job.adoptDirs.join(', ')}) – sie werden per par2-Prüfsumme geprüft statt neu geladen`, job);
    }
  }

  async onIndexDone(job: Job): Promise<void> {
    if (!job.adoptDirs.length || !job.files.some((f) => f.checking)) return;
    const index = job.files.filter((f) => f.isPar2 && !f.isRecovery);
    if (!index.every((f) => this.fileDone(f))) return;
    for (const f of index) {
      if (!f.finalName) continue;
      try { this.addEntries(job, parsePar2File(join(job.dir, f.finalName)).files); } catch { /* keine gültige par2 */ }
    }
    if (!job.par2Entries) job.par2Entries = [];
    for (const f of job.files) {
      if (!f.checking) continue;
      // ein Fehler bei einer Datei darf den Abschluss des Jobs nicht blockieren
      try { await this.tryAdopt(job, f); }
      catch (e: any) { this.log('warn', `Prüfung vorhandener Datei: ${e?.message ?? e}`, job); this.endCheck(job, f); }
    }
  }

  async existingFiles(job: Job): Promise<Array<{ path: string; size: number }>> {
    if (job.existing) return job.existing;
    const own = new Set(job.files.filter((f) => f.finished && f.finalName).map((f) => resolve(job.dir, f.finalName!).toLowerCase()));
    const list: Array<{ path: string; size: number }> = [];
    for (const d of job.adoptDirs) {
      let names: import('node:fs').Dirent[] = [];
      try { names = await fs.readdir(d, { withFileTypes: true }); } catch { continue; }
      for (const e of names) {
        if (!e.isFile() || e.name.endsWith('.neobinz-part')) continue;
        const p = join(d, e.name);
        if (own.has(resolve(p).toLowerCase())) continue;
        try { list.push({ path: p, size: (await fs.stat(p)).size }); } catch { /* weg */ }
      }
    }
    job.existing = list;
    return list;
  }

  /** Statuszeile während der Prüfung: „Prüfe vorhandene Dateien … 12 von 181“ */
  checkMessage(job: Job): void {
    const open = job.files.filter((x) => x.checking).length;
    const total = Math.max(job.checkTotal || 0, open);
    job.message = total > 1 ? `Prüfe vorhandene Dateien … ${total - open} von ${total}` : 'Prüfe vorhandene Dateien …';
  }

  endCheck(job: Job, f: JobFile): void {
    if (!f.checking) return;
    f.checking = false;
    if (job.message?.startsWith('Prüfe vorhandene Dateien …')) this.checkMessage(job);
    if (!job.files.some((x) => x.checking)) {
      if (job.message?.startsWith('Prüfe vorhandene Dateien …')) job.message = null;
      this.cleanupAdoptDirs(job).catch(() => {});
    }
    this.dirty = true;
    this.wake();
    this.emit('change');
  }

  /**
   * Nach erfolgreichem Abschluss: Ordner früherer Versuche, in denen nur noch par2-Dateien liegen
   * (deren Daten ja übernommen wurden), wegräumen – sofern par2-Dateien ohnehin gelöscht werden sollen.
   */
  async cleanupAdoptLeftovers(job: Job): Promise<void> {
    if (!this.cfg.post.deletePar2) return;
    const prefix = basename(job.dir).replace(/\.[0-9a-f]{12}$/i, '').toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const own = new RegExp(`^${prefix}\\.[0-9a-f]{12}$`, 'i');
    for (const d of job.adoptDirs) {
      if (resolve(d).toLowerCase() === resolve(job.dir).toLowerCase()) continue;
      if (!own.test(basename(d))) {
        // fremder Ordner (z. B. von Alt.Binz): keine Dateien löschen, auch keine par2 – nur entfernen, wenn leer
        await fs.rmdir(d).catch(() => {});
        continue;
      }
      let names: string[];
      try { names = await fs.readdir(d); } catch { continue; }
      const files: string[] = [];
      let onlyPar2 = true;
      for (const n of names) {
        const p = join(d, n);
        let st;
        try { st = await fs.stat(p); } catch { continue; }
        if (!st.isFile()) { onlyPar2 = false; break; }
        if (n.endsWith('.neobinz-part') || /\.par2$/i.test(n) || (await isPar2File(p))) files.push(p);
        else { onlyPar2 = false; break; }
      }
      if (!onlyPar2) continue;
      for (const p of files) await fs.rm(p, { force: true }).catch(() => {});
      await fs.rmdir(d).catch(() => {});
      if (files.length) this.log('info', `Reste des früheren Versuchs entfernt (${files.length} par2-Dateien in ${d})`, job);
    }
  }

  /**
   * Option „alles aufräumen“: nach Erfolg die Ordner früherer Versuche desselben Downloads löschen.
   * Eigene Auftragsordner (`Name.<12 Hex>`) werden ganz gelöscht; fremde Ordner, aus denen Dateien
   * übernommen wurden (z. B. von Alt.Binz), nur ihre Dateien auf oberster Ebene – Unterordner bleiben.
   */
  async cleanupEarlierAttempts(job: Job, finalDir: string | null): Promise<void> {
    const key = (p: string) => (process.platform === 'win32' ? resolve(p).toLowerCase() : resolve(p));
    const dl = this.cfg.downloadDir;
    const used = new Set(this.jobs.filter((j) => j !== job).map((j) => key(j.dir)));
    const protect = [finalDir, this.cfg.completeDir, dl].filter((p): p is string => !!p);
    const prefix = basename(job.dir).replace(/\.[0-9a-f]{12}$/i, '').toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const own = new RegExp(`^${prefix}\\.[0-9a-f]{12}$`, 'i');
    const cands = new Map<string, string>();
    for (const d of job.adoptDirs) cands.set(key(d), d);
    try {
      for (const e of await fs.readdir(dl, { withFileTypes: true })) if (e.isDirectory() && own.test(e.name)) cands.set(key(join(dl, e.name)), join(dl, e.name));
    } catch { /* Download-Ordner fehlt */ }
    for (const [k, d] of cands) {
      if (used.has(k) || !isStrictlyInside(d, dl) || protect.some((p) => isWithin(p, d))) continue;
      let n = 0;
      if (own.test(basename(d))) {
        const count = async (x: string): Promise<number> => {
          let c = 0;
          for (const e of await fs.readdir(x, { withFileTypes: true }).catch(() => [])) c += e.isDirectory() ? await count(join(x, e.name)) : 1;
          return c;
        };
        n = await count(d);
        await fs.rm(d, { recursive: true, force: true }).catch(() => {});
      } else {
        // Fremder Ordner, aus dem übernommen wurde: keine Dateien löschen, nur entfernen, wenn er leer ist
        // (nicht rekursiv; .neobinz-part-Reste des eigenen Jobs räumt removeIfEmpty im Job-Ordner weg)
        await fs.rmdir(d).catch(() => {});
      }
      if (n) this.log('info', `Reste früherer Versuche gelöscht: ${n} Datei(en) in ${d}`, job);
    }
  }

  /**
   * Dateien eines Verlaufseintrags endgültig löschen und den Eintrag entfernen. Nur Ordner, die
   * unterhalb des Fertig- oder Download-Ordners liegen (nie diese Ordner selbst oder einen laufenden Auftrag).
   */
  async deleteHistoryFiles(hid: string): Promise<string> {
    const h = this.history.find((x) => x.id === hid);
    if (!h) throw Object.assign(new Error('Eintrag nicht gefunden'), { status: 404 });
    const p = h.path ? resolve(h.path) : '';
    const roots = [this.cfg.completeDir, this.cfg.downloadDir];
    if (!p || !roots.some((r) => isStrictlyInside(p, r))) {
      throw Object.assign(new Error('Ordner liegt nicht in einem Download-Ordner – bitte selbst löschen'), { status: 400 });
    }
    if (this.jobs.some((j) => isWithin(j.dir, p) || isWithin(p, j.dir))) {
      throw Object.assign(new Error('Ein laufender Auftrag nutzt diesen Ordner'), { status: 409 });
    }
    const existed = existsSync(p);
    if (existed) await fs.rm(p, { recursive: true, force: true });
    this.deleteHistory(hid);
    const msg = existed ? `Dateien gelöscht: ${p}` : `Ordner war nicht mehr vorhanden: ${p}`;
    this.log('info', `[${h.name}] ${msg}`);
    this.emit('change');
    return msg;
  }

  /** Leere Ordner früherer Versuche entfernen (nur wenn wirklich leer). */
  async cleanupAdoptDirs(job: Job): Promise<void> {
    for (const d of job.adoptDirs) {
      if (resolve(d) === resolve(job.dir)) continue;
      try { if ((await fs.readdir(d)).length === 0) await fs.rmdir(d); } catch { /* bleibt */ }
    }
  }

  async tryAdopt(job: Job, f: JobFile): Promise<void> {
    if (!f.checking || f.finished || job.deleted) return;
    if (this.adoptBusy.has(f)) { this.adoptAgain.add(f); return; }
    if (f.status[0] === FAILED) { this.endCheck(job, f); return; }
    if (f.status[0] !== DONE) return; // auf Segment 0 warten
    if (!job.par2Entries) { if (!this.indexPending(job)) this.endCheck(job, f); return; }
    this.adoptBusy.add(f);
    try {
      while (f.writes > 0) await sleep(5);
      if (f.finished) { this.endCheck(job, f); return; }
      // Kennung der Datei aus dem ersten Artikel: MD5 der ersten 16 KiB
      const head = Buffer.alloc(16384);
      let n = 0;
      const fh = await fs.open(this.partPath(job, f), 'r');
      try { n = (await fh.read(head, 0, head.length, 0)).bytesRead; } finally { await fh.close(); }
      const md5 = (b: Buffer) => createHash('md5').update(b).digest('hex');
      const h16 = n >= 16384 ? md5(head) : null;
      const matches = job.par2Entries.filter((e) => (e.size >= 16384 ? h16 === e.md5_16k : n >= e.size && md5(head.subarray(0, e.size)) === e.md5_16k));
      for (const e of matches) {
        const list = await this.existingFiles(job);
        const cands = list.filter((c) => c.size === e.size).sort((a, b) => Number(basename(b.path) === e.name) - Number(basename(a.path) === e.name));
        for (const c of cands) {
          try {
            if ((await md5First16k(c.path)).md5 !== e.md5_16k) continue;
            if ((await md5File(c.path)) !== e.md5) continue;
          } catch { continue; }
          if (!f.checking || job.deleted) return;
          await this.adoptFile(job, f, e, c.path);
          const at = list.indexOf(c);
          if (at >= 0) list.splice(at, 1);
          return;
        }
      }
      if (!this.indexPending(job)) this.endCheck(job, f); // sonst auf den par2-Index der NZB warten
    } finally {
      this.adoptBusy.delete(f);
      if (this.adoptAgain.has(f)) {
        this.adoptAgain.delete(f);
        this.tryAdopt(job, f).catch((e) => { this.log('warn', `Prüfung vorhandener Datei: ${e?.message ?? e}`, job); this.endCheck(job, f); });
      }
    }
  }

  async adoptFile(job: Job, f: JobFile, e: Par2FileEntry, src: string): Promise<void> {
    // „fertig“ erst nach dem Verschieben setzen – sonst kann die Nachbearbeitung starten, während die
    // Datei (bei anderem Laufwerk: kopiert) noch unterwegs ist. f.checking hält den Download so lange an.
    await this.closeFile(f);
    await fs.rm(this.partPath(job, f), { force: true });
    let name: string;
    if (resolve(dirname(src)).toLowerCase() === resolve(job.dir).toLowerCase()) {
      name = basename(src);
    } else {
      await fs.mkdir(job.dir, { recursive: true });
      name = await uniqueName(job.dir, sanitizeFilename(e.name, `datei${f.index}`));
      await moveFile(src, join(job.dir, name));
    }
    if (job.deleted) return;
    job.adoptedFrom.add(resolve(dirname(src)).toLowerCase());
    f.finished = true;
    f.status.fill(DONE);
    f.segDone = f.status.length; f.doneBytes = f.totalBytes;
    f.segFailed = 0; f.failedBytes = 0; f.crcErrors = 0;
    f.fileSize = e.size;
    f.finalName = name;
    f.md5ok = true;
    job.retry = job.retry.filter((r) => r.f !== f);
    this.log('info', `${name}: schon vorhanden und per MD5 bestätigt – wird nicht neu geladen`, job);
    this.endCheck(job, f);
    this.checkJobProgress(job);
  }

  // ---------------------------------------------------------------- Persistenz
  scheduleSave(): void {
    if (this.saveTimer) return;
    // frühestens 3 s nach dem letzten Speichern, nach einem Fehler erst nach Ablauf des Backoffs
    const now = Date.now();
    const delay = Math.max(SAVE_INTERVAL_MS - (now - this.lastSave), this.saveRetryAt - now, 0);
    this.saveTimer = setTimeout(() => { this.saveTimer = null; this.saveNow().catch(() => {}); }, Math.max(delay, 50));
    this.saveTimer.unref?.();
  }

  /**
   * Speichert queue.json und history.json. Schlägt das fehl, bleibt der Zustand „ungespeichert“ und
   * der Takt versucht es mit Backoff erneut (3 s → 6 s → … 60 s). Wirft nie.
   */
  async saveNow(): Promise<boolean> {
    this.dirty = false;
    const watchRev = this.watchRev;
    const queue = this.jobs.map((j) => ({
      id: j.id, name: j.name, password: j.password, category: j.category, added: j.added,
      started: j.started, paused: j.paused, dir: j.dir, recoveryUnheld: j.recoveryUnheld, postRetried: j.postRetried, spaceIgnore: j.spaceIgnore,
      files: j.files.map((f) => ({
        index: f.index, yencName: f.yencName, fileSize: f.fileSize, held: f.held, skipped: f.skipped,
        finished: f.finished, finalName: f.finalName, crcErrors: f.crcErrors, md5ok: f.md5ok || undefined,
        completeError: f.completeError ?? undefined,
        status: Buffer.from(f.status.map((x) => (x === ACTIVE ? PENDING : x))).toString('base64'),
        tried: Buffer.from(f.tried.buffer, f.tried.byteOffset, f.tried.byteLength).toString('base64'),
      })),
    }));
    const dir = dataDir();
    try {
      await writeJsonAtomic(join(dir, 'queue.json'), { version: 1, paused: this.paused, serverIds: this.serverIds(), jobs: queue, watchPending: this.watchPending });
      await writeJsonAtomic(join(dir, 'history.json'), this.history);
      if (this.statsDirty) {
        this.statsDirty = false;
        try { await writeJsonAtomic(join(dir, 'stats.json'), this.stats); } catch (e) { this.statsDirty = true; throw e; }
        this.statsSavedAt = Date.now();
      }
    } catch (e: any) {
      this.dirty = true;
      this.saveBackoff = this.saveBackoff ? Math.min(this.saveBackoff * 2, SAVE_BACKOFF_MAX_MS) : SAVE_BACKOFF_MS;
      this.saveRetryAt = Date.now() + this.saveBackoff;
      this.saveFailures++;
      if (this.saveFailures === 1) this.log('error', `Speichern fehlgeschlagen: ${errMsg(e)}`);
      return false;
    }
    this.lastSave = Date.now();
    this.watchSavedRev = watchRev;
    if (this.saveFailures > 0) this.log('info', `Speichern wieder möglich (nach ${this.saveFailures} Fehlversuchen)`);
    this.saveFailures = 0;
    this.saveBackoff = 0;
    this.saveRetryAt = 0;
    return true;
  }

  async loadState(): Promise<void> {
    const dir = dataDir();
    const readJson = async (p: string) => {
      for (const c of [p, p + '.bak']) {
        try { return JSON.parse(await fs.readFile(c, 'utf8')); } catch { /* nächste */ }
      }
      return null;
    };
    const hist = await readJson(join(dir, 'history.json'));
    if (Array.isArray(hist)) this.history = hist;
    const st = normalizeStats(await readJson(join(dir, 'stats.json')));
    if (st) this.stats = st;
    else {
      // erste Statistik (Update von einer älteren Version): aus dem bisherigen Verlauf füllen
      this.stats = seedFromHistory(this.history);
      // Beginn der Aufzeichnung gleich festhalten (sonst beim nächsten Speichern)
      try { await writeJsonAtomic(join(dir, 'stats.json'), this.stats); this.statsSavedAt = Date.now(); } catch { this.statsDirty = true; }
    }
    const q = await readJson(join(dir, 'queue.json'));
    if (!q || !Array.isArray(q.jobs)) return;
    // `tried`-Bits gehören zu Server-Positionen: andere Serverliste → Bits gelten nicht mehr
    const savedIds = Array.isArray(q.serverIds) ? q.serverIds.map(String) : null;
    const resetTried = !savedIds || savedIds.join('\n') !== this.serverIds().join('\n');
    for (const sj of q.jobs) {
      try {
        const xml = await fs.readFile(join(dir, 'nzb', `${sj.id}.nzb`), 'utf8');
        const doc = parseNzb(xml);
        const job = this.buildJob(sj.id, sj.name, doc, { password: sj.password, category: sj.category, added: sj.added, paused: sj.paused });
        job.dir = sj.dir;
        job.started = sj.started;
        job.recoveryUnheld = !!sj.recoveryUnheld;
        job.postRetried = !!sj.postRetried;
        job.spaceIgnore = !!sj.spaceIgnore;
        const byIndex = new Map<number, JobFile>(job.files.map((f) => [f.index, f]));
        for (const sf of sj.files) {
          const f = byIndex.get(sf.index);
          if (!f) continue;
          Object.assign(f, {
            yencName: sf.yencName, fileSize: sf.fileSize, held: sf.held, skipped: sf.skipped, finished: sf.finished, finalName: sf.finalName,
            crcErrors: sf.crcErrors ?? 0, md5ok: !!sf.md5ok, completeError: typeof sf.completeError === 'string' ? sf.completeError : null,
          });
          const st = Buffer.from(sf.status, 'base64');
          if (st.length === f.status.length) f.status.set(st);
          const tr = Buffer.from(sf.tried ?? '', 'base64');
          if (tr.length === f.tried.byteLength && !(resetTried && !f.finished)) new Uint8Array(f.tried.buffer).set(tr);
          // „fertig“, aber nie umbenannt (Absturz beim Fertigstellen bzw. ältere Version) – vor der Teildatei-Prüfung unten
          if (f.finished && !f.finalName && f.completeError === null && f.status.some((x) => x === DONE)) {
            if (existsSync(this.partPath(job, f))) {
              f.finished = false; // Teildatei noch da: beim Start erneut fertigstellen
            } else {
              const nm = this.chooseName(f);
              let size = -1;
              try { size = statSync(join(job.dir, nm)).size; } catch { /* nicht da */ }
              if (f.fileSize && size === f.fileSize) f.finalName = nm; // Umbenennen hatte schon geklappt
              else f.completeError = 'Teildatei fehlt';
            }
          }
          // Wurde eine Teildatei gelöscht? Dann alle "fertig"-Segmente zurücksetzen
          if (!f.finished && !existsSync(this.partPath(job, f))) {
            // Absturz zwischen Umbenennen und Speichern? Dann liegt die fertige Datei schon da.
            const nm = this.chooseName(f);
            let size = -1;
            try { size = statSync(join(job.dir, nm)).size; } catch { /* nicht da */ }
            if (f.fileSize && size === f.fileSize) {
              for (let s = 0; s < f.status.length; s++) if (f.status[s] !== FAILED) f.status[s] = DONE;
              f.finished = true;
              f.finalName = nm;
            } else {
              f.status.fill(PENDING);
            }
          }
          for (let s = 0; s < f.status.length; s++) {
            const b = f.nzb.segments[s].bytes;
            if (f.status[s] === DONE) { f.segDone++; f.doneBytes += b; }
            else if (f.status[s] === FAILED) { f.segFailed++; f.failedBytes += b; }
            else if (f.tried[s] !== 0) job.retry.push({ f, s });
          }
        }
        if (job.paused) job.status = 'paused';
        await this.startAdoptCheck(job, q.jobs.map((x: any) => x.dir));
        if (job.files.some((x) => x.isPar2 && !x.isRecovery) && job.files.every((x) => !x.isPar2 || x.isRecovery || x.finished)) await this.onIndexDone(job);
        this.jobs.push(job);
      } catch (e: any) {
        this.log('error', `Job „${sj.name}“ konnte nicht wiederhergestellt werden: ${e?.message ?? e}`);
      }
    }
    if (q.paused) this.paused = true;
    // Quittungen gelten nur, wenn ihr Auftrag geladen wurde; ohne `jobId` (0.6.2) wie bisher immer
    if (Array.isArray(q.watchPending)) {
      // „Auftrag bekannt“: in der Warteschlange, im Verlauf oder als erledigt markiert (jobDone)
      const ids = new Set([...this.jobs.map((j) => j.id), ...this.history.map((h: any) => h?.id).filter((x: any) => typeof x === 'string')]);
      for (const x of q.watchPending) {
        if (typeof x?.path !== 'string' || typeof x.size !== 'number' || typeof x.mtime !== 'number') continue;
        const r: WatchReceipt = { path: x.path, size: x.size, mtime: x.mtime };
        if (typeof x.jobId === 'string') r.jobId = x.jobId;
        if (x.jobDone === true) r.jobDone = true;
        if (r.jobId === undefined || r.jobDone || ids.has(r.jobId)) { this.watchPending.push(r); this.watchRestored.add(r); }
        else this.watchLost.push(r);
      }
    }
  }
}

/** Namensteil des Job-Ordners vor `.<12 Hex>`: höchstens 200 Byte UTF-8. */
export function jobDirStem(name: string): string {
  return truncateUtf8(name, JOB_DIR_STEM_BYTES);
}

function rank(f: JobFile): number {
  if (f.isPar2 && !f.isRecovery) return 0;
  if (f.isRecovery) return 2;
  return 1;
}

async function uniqueName(dir: string, name: string): Promise<string> {
  if (!existsSync(join(dir, name))) return name;
  const dot = name.lastIndexOf('.');
  const stem = dot > 0 ? name.slice(0, dot) : name;
  const ext = dot > 0 ? name.slice(dot) : '';
  for (let i = 1; ; i++) {
    const n = `${stem} (${i})${ext}`;
    if (!existsSync(join(dir, n))) return n;
  }
}

async function uniqueDir(parent: string, name: string): Promise<string> {
  let p = join(parent, name);
  for (let i = 1; existsSync(p); i++) p = join(parent, `${name} (${i})`);
  return p;
}

async function removeIfEmpty(dir: string): Promise<void> {
  try {
    const rest = (await fs.readdir(dir)).filter((n) => !n.endsWith('.neobinz-part'));
    if (rest.length === 0) await fs.rm(dir, { recursive: true, force: true });
  } catch { /* egal */ }
}

async function md5File(p: string): Promise<string> {
  const h = createHash('md5');
  const fh = await fs.open(p, 'r');
  try {
    const buf = Buffer.alloc(4 * 1024 * 1024);
    let pos = 0;
    for (;;) {
      const { bytesRead } = await fh.read(buf, 0, buf.length, pos);
      if (!bytesRead) break;
      h.update(buf.subarray(0, bytesRead));
      pos += bytesRead;
    }
  } finally {
    await fh.close();
  }
  return h.digest('hex');
}

async function moveFile(from: string, to: string): Promise<void> {
  try {
    await fs.rename(from, to);
  } catch (e: any) {
    if (e?.code !== 'EXDEV') throw e;
    await fs.copyFile(from, to);
    await fs.rm(from, { force: true });
  }
}
