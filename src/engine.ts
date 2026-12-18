// Download-Engine: Warteschlange, Verteilung der Artikel auf Server/Verbindungen,
// Zusammenbau der Dateien, Persistenz und Übergabe an die Nachbearbeitung.
import { promises as fs, existsSync, statSync, readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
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
import { sanitizeFilename, id as newId, TokenBucket, sleep, formatBytes, isWithin, isStrictlyInside } from './util.ts';
import { dataDir, writeJsonAtomic } from './config.ts';

/** Einzige Quelle der Versionsnummer ist package.json (wird mit installiert). */
export const VERSION: string = (() => {
  try { return String(JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version || '0.0.0'); }
  catch { return '0.0.0'; }
})();

const PENDING = 0, ACTIVE = 1, DONE = 2, FAILED = 3;
const MAX_SOFT_ERRORS = 4; // Verbindungsfehler pro Segment & Server, danach wie "nicht gefunden"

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
  blockedUntil: number;
  lastOk: number;               // letzter erfolgreich geladener Artikel / letzte erfolgreiche Anmeldung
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
  diskFree: number | null = null;
  wakers: Array<() => void> = [];
  postQueue: Job[] = [];
  postRunning = false;
  saveTimer: NodeJS.Timeout | null = null;
  dirty = false;
  timers: NodeJS.Timeout[] = [];

  constructor(cfg: Config) {
    super();
    this.cfg = cfg;
    this.bucket = new TokenBucket(cfg.speedLimitBps);
  }

  // ---------------------------------------------------------------- Logging
  log(level: LogEntry['level'], msg: string, job?: Job): void {
    const e: LogEntry = { time: Date.now(), level, msg: job ? `[${job.name}] ${msg}` : msg };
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
    this.tools = await findTools(this.cfg.tools).catch(() => this.tools);
    await this.loadState();
    this.startWorkers();
    this.timers.push(setInterval(() => this.tick(), 1000));
    this.timers.push(setInterval(() => this.checkDisk().catch(() => {}), 10_000));
    this.timers.push(setInterval(() => this.scanWatchDir().catch(() => {}), 5_000));
    await this.checkDisk().catch(() => {});
    const t = this.tools;
    this.log('info', `NeoBinz ${VERSION} gestartet – par2: ${t.par2 ? 'ok' : 'fehlt'}, 7-Zip: ${t.sevenZip ? 'ok' : 'fehlt'}, unrar: ${t.unrar ? 'ok' : 'fehlt'}, Decoder-Threads: ${this.pool.disabled ? 1 : this.pool.size}`);
    for (const j of [...this.jobs]) this.checkJobProgress(j);
  }

  async stop(): Promise<void> {
    this.running = false;
    this.gen++;
    for (const t of this.timers) clearInterval(t);
    this.wake();
    await this.saveNow();
    for (const j of this.jobs) for (const f of j.files) await this.closeFile(f);
    await this.pool.stop();
  }

  async applyConfig(cfg: Config): Promise<void> {
    const serversChanged = JSON.stringify(cfg.servers) !== JSON.stringify(this.cfg.servers);
    this.cfg = cfg;
    this.bucket.setRate(cfg.speedLimitBps);
    await fs.mkdir(cfg.downloadDir, { recursive: true }).catch(() => {});
    await fs.mkdir(cfg.completeDir, { recursive: true }).catch(() => {});
    this.tools = await findTools(cfg.tools).catch(() => this.tools);
    if (serversChanged) this.startWorkers();
    this.recheckSpace();
    this.wake();
  }

  async rescanTools(): Promise<FoundTools> {
    this.tools = await findTools(this.cfg.tools);
    return this.tools;
  }

  // ---------------------------------------------------------------- Worker
  startWorkers(): void {
    const gen = ++this.gen;
    this.servers = this.cfg.servers.slice(0, 32).map((cfg, i) => ({
      cfg, bit: 1 << i, active: 0, errors: 0, lastError: null, blockedUntil: 0, lastOk: 0, limitLogged: 0, live: new Set(),
      usable: cfg.enabled && !(cfg.username && !cfg.password),
    }));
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

  async runWorker(srv: ServerRuntime, gen: number): Promise<void> {
    let conn: NntpConnection | null = null;
    let backoff = 0;
    let idleSince = Date.now();
    const alive = () => this.running && this.gen === gen;
    while (alive()) {
      if (Date.now() < srv.blockedUntil) { await this.waitForWork(1000); continue; }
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
          conn = new NntpConnection({
            host: srv.cfg.host, port: srv.cfg.port, ssl: srv.cfg.ssl,
            rejectUnauthorized: srv.cfg.rejectUnauthorized,
            username: srv.cfg.username, password: srv.cfg.password, timeoutMs: 60_000,
          });
          await conn.connect();
          srv.lastOk = Date.now(); // Anmeldung klappt – Zugangsdaten sind richtig
          srv.live.add(conn);
          if (srv.lastError) srv.lastError = null;
        }
        const job = task.job;
        conn.onBytes = (n) => { this.bytesWindow += n; job.bytesWindow += n; };
        await this.bucket.take(task.seg.bytes);
        const body = await conn.body(task.seg.messageId);
        let part: YencPart;
        try {
          part = await this.pool.decode(body);
        } catch (e: any) {
          throw Object.assign(new Error(`Dekodierfehler: ${e?.message ?? e}`), { decode: true });
        }
        await this.writePart(task, part);
        this.finishSegment(task, DONE, part.crcOk === false);
        srv.lastOk = Date.now();
        if (srv.lastError) srv.lastError = null; // Server funktioniert wieder
        backoff = 0;
      } catch (e: any) {
        if (e instanceof ArticleNotFoundError || e?.decode) {
          this.markNotFound(task, srv);
        } else {
          // Verbindungs-/Protokollfehler: Segment zurücklegen, Verbindung neu aufbauen
          const authFail = e instanceof NntpError && [481, 482, 502].includes((e as any).code);
          // Verbindungslimit: der Server meldet es so, oder andere Verbindungen laden gerade erfolgreich
          // (dann können die Zugangsdaten nicht falsch sein). Nur diese Verbindung wartet, kein Fehlerhinweis.
          const limit = e instanceof NntpError && (e.limit || (authFail && (srv.live.size > 0 || Date.now() - srv.lastOk < 5 * 60_000)));
          if (limit) {
            this.releaseSegment(task);
            if (conn) srv.live.delete(conn);
            conn?.close();
            conn = null;
            if (Date.now() - srv.limitLogged > 5 * 60_000) {
              srv.limitLogged = Date.now();
              this.log('warn', `Server ${srv.cfg.name}: Anbieter lässt gerade nicht alle ${srv.cfg.connections} Verbindungen zu (${e.message}) – überzählige Verbindungen versuchen es später erneut`);
            }
            await sleep(20_000 + Math.random() * 20_000);
            continue;
          }
          const f = task.f;
          f.softErrors[task.s]++;
          if (f.softErrors[task.s] >= MAX_SOFT_ERRORS) {
            f.softErrors[task.s] = 0;
            this.markNotFound(task, srv);
          } else {
            this.releaseSegment(task);
          }
          srv.errors++;
          if (conn) srv.live.delete(conn);
          conn?.close();
          conn = null;
          srv.lastError = String(e?.message ?? e);
          if (authFail) {
            // nur diese Verbindung pausiert; laufende Verbindungen des Servers laden weiter
            if (Date.now() - srv.limitLogged > 60_000) {
              srv.limitLogged = Date.now();
              this.log('error', `Server ${srv.cfg.name}: ${srv.lastError} – neuer Versuch in 60 s`);
            }
            await sleep(60_000);
          } else {
            backoff = Math.min(backoff ? backoff * 2 : 1000, 30_000);
            if (backoff >= 8000) this.log('warn', `Server ${srv.cfg.name}: ${srv.lastError} – warte ${backoff / 1000} s`);
            await sleep(backoff);
          }
        }
      } finally {
        srv.active--;
        task.job.active--;
      }
    }
    if (conn) srv.live.delete(conn);
    conn?.quit().catch(() => {});
  }

  /** Niedrigste Priorität unter den aktiven Servern, die dieses Segment noch nicht hatten. */
  levelFor(tried: number): number {
    let best = Infinity;
    for (const s of this.servers) {
      if (!s.usable || (tried & s.bit)) continue;
      if (s.cfg.priority < best) best = s.cfg.priority;
    }
    return best;
  }

  pickTask(srv: ServerRuntime): Task | null {
    const primary = this.levelFor(0);
    for (const job of this.jobs) {
      if (job.paused || job.spaceBlocked || !job.spaceChecked || job.deleted || job.status === 'done' || job.status === 'failed' || this.isPostStatus(job.status)) continue;
      // 1. Retry-Liste (Segmente, die ein anderer Server nicht hatte)
      for (let i = 0; i < job.retry.length; i++) {
        const r = job.retry[i];
        const tried = r.f.tried[r.s];
        if (tried & srv.bit) continue;
        if (this.levelFor(tried) !== srv.cfg.priority) continue;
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
    if (t.f.tried[t.s] === 0) t.f.cursor = Math.min(t.f.cursor, t.s);
    else t.job.retry.push({ f: t.f, s: t.s });
    this.wake();
  }

  markNotFound(t: Task, srv: ServerRuntime): void {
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
      f.opening = (async () => {
        await fs.mkdir(job.dir, { recursive: true });
        const p = this.partPath(job, f);
        const h = await fs.open(p, existsSync(p) ? 'r+' : 'w+');
        f.handle = h;
        return h;
      })();
      f.opening.catch(() => { f.opening = null; });
    }
    return f.opening;
  }

  async closeFile(f: JobFile): Promise<void> {
    const h = f.handle;
    f.handle = null;
    f.opening = null;
    if (h) await h.close().catch(() => {});
  }

  async writePart(t: Task, part: YencPart): Promise<void> {
    const { job, f } = t;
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
    f.writes++;
    try {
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
      if (f.handle && f.fileSize) await f.handle.truncate(f.fileSize).catch(() => {});
      await this.closeFile(f);
      const name = await uniqueName(job.dir, this.chooseName(f));
      await fs.rename(part, join(job.dir, name));
      f.finalName = name;
      if (f.segFailed > 0) this.log('warn', `${name}: ${f.segFailed} von ${f.status.length} Artikeln fehlen`, job);
    }
    this.dirty = true;
    if (f.isPar2 && !f.isRecovery) await this.onIndexDone(job);
    this.checkJobProgress(job);
  }

  checkJobProgress(job: Job): void {
    const main = job.files.filter((f) => !f.held && !f.skipped);
    if (!main.every((f) => f.finished)) return;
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
          verifiedFiles: job.files.filter((f) => f.md5ok && f.finalName).map((f) => f.finalName!) },
        this.cfg.post, this.tools,
        (m) => this.log('info', m, job),
        (s) => { job.status = stageMap[s] ?? 'postprocessing'; job.postPct = null; job.postDetail = null; },
        (p, d) => { job.postPct = p === null ? null : Math.round(p * 10) / 10; if (d !== undefined) job.postDetail = d; },
      );
    } catch (e: any) {
      result = { ok: false, message: `Nachbearbeitung abgebrochen: ${e?.message ?? e}`, finalDir: job.dir, renamed: [], repaired: false, extracted: [] };
    }
    // Reparatur fehlgeschlagen, aber übersprungene Reparaturdaten vorhanden → nachladen und erneut versuchen
    if (!result.ok && !job.postRetried && job.files.some((f) => f.skipped)) {
      job.postRetried = true;
      job.postQueued = false; // nach dem Nachladen darf die Nachbearbeitung erneut laufen
      this.unholdRecovery(job, `${result.message} – lade Reparaturdaten nach`);
      return;
    }
    const failedSegs = job.files.reduce((a, f) => a + f.segFailed, 0);
    const size = job.files.reduce((a, f) => a + (f.skipped ? 0 : f.totalBytes), 0);
    const entry: HistoryView = {
      id: job.id,
      name: job.name,
      status: result.ok ? 'done' : 'failed',
      sizeBytes: size,
      completedAt: Date.now(),
      durationSec: Math.round((Date.now() - (job.started ?? job.added)) / 1000),
      path: result.finalDir,
      message: result.message + (failedSegs && result.ok ? ` (${failedSegs} fehlende Artikel repariert)` : ''),
      log: job.log.slice(-100),
    };
    this.log(result.ok ? 'info' : 'error', `${result.ok ? 'Fertig' : 'Fehlgeschlagen'}: ${result.message}`, job);
    this.history.unshift(entry);
    if (this.history.length > 500) this.history.length = 500;
    this.jobs = this.jobs.filter((j) => j !== job);
    if (result.ok) {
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
  async addNzb(xml: string, fileName: string, opts: { password?: string | null; category?: string | null; name?: string | null; paused?: boolean } = {}): Promise<string> {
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
    await fs.writeFile(join(dataDir(), 'nzb', `${jid}.nzb`), serializeNzb(doc), 'utf8');
    await this.startAdoptCheck(job);
    this.jobs.push(job);
    await this.evaluateSpace().catch(() => { job.spaceChecked = true; });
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
    const res = await fetch(u, { signal: AbortSignal.timeout(60_000), redirect: 'follow' });
    if (!res.ok) throw new Error(`Download der NZB fehlgeschlagen: HTTP ${res.status}`);
    const len = Number(res.headers.get('content-length') || 0);
    if (len > 200 * 1024 * 1024) throw new Error('NZB ist zu groß');
    const text = await res.text();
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
        handle: null, opening: null, writes: 0, checking: false, md5ok: false,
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
      dir: join(this.cfg.downloadDir, `${name}.${jid}`),
      nzb: doc, files, retry: [], active: 0, deleted: false, recoveryUnheld: false, postRetried: false,
      bytesWindow: 0, speedBps: 0, log: [],
      adoptDirs: [], par2Entries: null, existing: null, postPct: null, postDetail: null,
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

  deleteHistory(hid: string | null): void {
    const removed = hid ? this.history.filter((x) => x.id === hid) : this.history;
    for (const h of removed) fs.rm(join(dataDir(), 'nzb', `${h.id}.nzb`), { force: true }).catch(() => {});
    this.history = hid ? this.history.filter((x) => x.id !== hid) : [];
    this.dirty = true;
  }

  // ---------------------------------------------------------------- Takt
  tick(): void {
    this.speedBps = this.bytesWindow;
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

  async scanWatchDir(): Promise<void> {
    const dir = this.cfg.watchDir;
    if (!dir || !existsSync(dir)) return;
    for (const e of await fs.readdir(dir, { withFileTypes: true })) {
      if (!e.isFile() || !/\.nzb$/i.test(e.name)) continue;
      const p = join(dir, e.name);
      try {
        const st = await fs.stat(p);
        if (Date.now() - st.mtimeMs < 2000) continue; // wird evtl. noch geschrieben
        await this.addNzb(await fs.readFile(p, 'utf8'), e.name);
        await fs.rename(p, p + '.hinzugefuegt');
      } catch (err: any) {
        this.log('error', `Überwachter Ordner: ${e.name}: ${err?.message ?? err}`);
        await fs.rename(p, p + '.fehler').catch(() => {});
      }
    }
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
    for (const e of entries) {
      if (!e.isDirectory()) continue;
      const n = e.name.toLowerCase();
      if (n !== lname && !n.startsWith(lname + '.')) continue;
      const d = join(this.cfg.downloadDir, e.name);
      if (key(d) === key(job.dir) || used.has(key(d))) continue;
      if (await hasFiles(d)) out.push(d);
    }
    return out;
  }

  indexPending(job: Job): boolean {
    const index = job.files.filter((f) => f.isPar2 && !f.isRecovery);
    return index.length > 0 && !index.every((f) => f.finished);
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
    if (!index.every((f) => f.finished)) return;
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
    for (const d of job.adoptDirs) {
      if (resolve(d).toLowerCase() === resolve(job.dir).toLowerCase()) continue;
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
        for (const e of await fs.readdir(d, { withFileTypes: true }).catch(() => [])) {
          if (!e.isFile()) continue;
          await fs.rm(join(d, e.name), { force: true }).then(() => { n++; }, () => {});
        }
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
    this.saveTimer = setTimeout(() => { this.saveTimer = null; this.saveNow().catch((e) => this.log('error', `Speichern fehlgeschlagen: ${e?.message ?? e}`)); }, 3000);
  }

  async saveNow(): Promise<void> {
    this.dirty = false;
    const queue = this.jobs.map((j) => ({
      id: j.id, name: j.name, password: j.password, category: j.category, added: j.added,
      started: j.started, paused: j.paused, dir: j.dir, recoveryUnheld: j.recoveryUnheld, postRetried: j.postRetried, spaceIgnore: j.spaceIgnore,
      files: j.files.map((f) => ({
        index: f.index, yencName: f.yencName, fileSize: f.fileSize, held: f.held, skipped: f.skipped,
        finished: f.finished, finalName: f.finalName, crcErrors: f.crcErrors, md5ok: f.md5ok || undefined,
        status: Buffer.from(f.status.map((x) => (x === ACTIVE ? PENDING : x))).toString('base64'),
        tried: Buffer.from(f.tried.buffer, f.tried.byteOffset, f.tried.byteLength).toString('base64'),
      })),
    }));
    const dir = dataDir();
    await writeJsonAtomic(join(dir, 'queue.json'), { version: 1, paused: this.paused, jobs: queue });
    await writeJsonAtomic(join(dir, 'history.json'), this.history);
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
    const q = await readJson(join(dir, 'queue.json'));
    if (!q || !Array.isArray(q.jobs)) return;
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
          Object.assign(f, { yencName: sf.yencName, fileSize: sf.fileSize, held: sf.held, skipped: sf.skipped, finished: sf.finished, finalName: sf.finalName, crcErrors: sf.crcErrors ?? 0, md5ok: !!sf.md5ok });
          const st = Buffer.from(sf.status, 'base64');
          if (st.length === f.status.length) f.status.set(st);
          const tr = Buffer.from(sf.tried ?? '', 'base64');
          if (tr.length === f.tried.byteLength) new Uint8Array(f.tried.buffer).set(tr);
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
  }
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
