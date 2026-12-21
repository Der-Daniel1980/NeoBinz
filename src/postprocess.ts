// Nachbearbeitung: Tools finden, par2 prüfen/reparieren, entpacken, aufräumen, Skript.
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { constants as fsc } from 'node:fs';
import { access, copyFile, lstat, mkdir, readdir, realpath, rename, rm, rmdir, stat, unlink } from 'node:fs/promises';
import os from 'node:os';
import { basename, delimiter, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deobfuscate, isPar2File, parsePar2File, type Par2FileEntry } from './par2.ts';
import { volumeInfo } from './diskspace.ts';
import { isWithin } from './util.ts';
import type { FoundTools, PostConfig, PostJob, PostResult, PostStage, ToolPaths } from './types.ts';

const IS_WIN = process.platform === 'win32';

// ---------------------------------------------------------------- Prozesse

export interface RunResult { code: number | null; output: string; error: string | null }

/**
 * Baut Kommando + Argumente. Pfade auf Skripte (.js/.mjs/.cjs/.ts) werden mit dem laufenden
 * Node ausgeführt – so lassen sich in Tests Fake-Tools einschleusen (auch unter Windows ohne Shell).
 */
export function buildCommand(tool: string, args: string[]): { cmd: string; args: string[] } {
  if (/\.(m?js|cjs|ts)$/i.test(tool)) return { cmd: process.execPath, args: [tool, ...args] };
  return { cmd: tool, args };
}

/** Fortschritts- und Routinezeilen von par2/7z/unrar, die nicht ins Protokoll gehören. */
const NOISE = /^\s*(\d{1,3}%(\s.*)?|(Loading|Scanning|Repairing|Opening|Verifying source files|Verifying repaired files|Scanning extra files)\b.*|Target: ".*" - found\.)\s*$/;

/** Wandelt die Ausgabe von par2 in einen Gesamtfortschritt um (Dateien × Prozent der aktuellen Datei). */
export function par2ProgressParser(cb: (pct: number | null, detail: string) => void): (chunk: string) => void {
  let total = 0, targets = 0, best = 0, rest = '';
  // par2 schreibt gepuffert in die Pipe: Zeilen können über Blöcke verteilt sein → nur ganze Zeilen auswerten
  return (data: string) => {
    const buf = rest + data;
    const cut = Math.max(buf.lastIndexOf('\n'), buf.lastIndexOf('\r'));
    if (cut < 0) { rest = buf.slice(-4096); return; }
    rest = buf.slice(cut + 1);
    const chunk = buf.slice(0, cut + 1);
    const tm = /There are (\d+) recoverable files/.exec(chunk);
    if (tm) total = Number(tm[1]);
    if (/Verifying repaired files/.test(chunk)) { targets = 0; best = 0; }
    targets += (chunk.match(/Target: "[^"]*" - /g) ?? []).length;
    const all = [...chunk.matchAll(/(Loading|Scanning|Repairing)[^\r\n%]*?(\d{1,3}(?:\.\d+)?)%/g)];
    const last = all.at(-1);
    if (last && last[1] === 'Repairing') { best = 0; cb(Math.min(100, Number(last[2])), 'Repariere'); return; }
    if (total && (targets > 0 || (last && last[1] === 'Scanning'))) {
      const cur = last && last[1] === 'Scanning' ? Number(last[2]) / 100 : 0;
      // nur vorwärts (mehrere Dateien werden parallel geprüft)
      best = Math.max(best, Math.min(100, ((Math.min(total, targets + cur)) / total) * 100));
      cb(best, `Prüfe Datei ${Math.min(total, targets + 1)} von ${total}`);
    } else if (last && last[1] === 'Loading') {
      cb(null, 'Lade Reparaturdaten'); // mehrere par2-Dateien je 0–100 % → ohne Prozentangabe
    }
  };
}

/** Letzte Prozentangabe in der Ausgabe von 7z (-bsp1) bzw. unrar. */
export function percentIn(chunk: string): number | null {
  const all = [...chunk.matchAll(/(\d{1,3})%/g)];
  if (!all.length) return null;
  const v = Number(all[all.length - 1][1]);
  return v >= 0 && v <= 100 ? v : null;
}

const DISK_FULL = /not enough space|no space left|disk (is )?full|nicht genügend speicher|datenträger ist voll|ENOSPC/i;

function fmtSize(n: number): string {
  const u = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
  return `${n.toFixed(i ? 1 : 0).replace('.', ',')} ${u[i]}`;
}

/** Klare Meldung, wenn das Entpacken an voller Festplatte gescheitert ist. */
async function diskFullHint(target: string, detail: string | undefined): Promise<string | null> {
  const vol = await volumeInfo(target);
  if (!DISK_FULL.test(detail ?? '') && !(vol && vol.free < 256 * 1024 * 1024)) return null;
  return `Entpacken fehlgeschlagen: Festplatte voll${vol ? ` (nur noch ${fmtSize(vol.free)} frei)` : ''} – Platz schaffen und „Erneut versuchen“`;
}

export function runTool(tool: string, args: string[], opts: { cwd?: string; label?: string; log?: (m: string) => void; maxLogLines?: number; onOutput?: (chunk: string) => void } = {}): Promise<RunResult> {
  const { cmd, args: a } = buildCommand(tool, args);
  const label = opts.label ?? basename(tool);
  const maxLines = opts.maxLogLines ?? 400;
  return new Promise((resolveP) => {
    let output = '';
    let logged = 0;
    const pending = { out: '', err: '' };
    const emit = (line: string) => {
      line = line.replace(/[\r\b]/g, '').trimEnd();
      if (!line.trim() || NOISE.test(line)) return;
      if (logged < maxLines) opts.log?.(`[${label}] ${line.length > 300 ? line.slice(0, 300) + '…' : line}`);
      logged++;
    };
    const feed = (key: 'out' | 'err', chunk: string) => {
      output += chunk;
      if (opts.onOutput) { try { opts.onOutput(chunk); } catch { /* Anzeige egal */ } }
      pending[key] += chunk;
      const parts = pending[key].split(/\n|\r(?!\n)|\x08+/); // 7z -bsp1 überschreibt mit Rückschritten
      pending[key] = parts.pop() ?? '';
      parts.forEach(emit);
    };
    let child;
    try {
      child = spawn(cmd, a, { shell: false, windowsHide: true, cwd: opts.cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (e) {
      resolveP({ code: null, output, error: (e as Error).message });
      return;
    }
    child.stdout.setEncoding('utf8').on('data', (c: string) => feed('out', c));
    child.stderr.setEncoding('utf8').on('data', (c: string) => feed('err', c));
    child.on('error', (e) => resolveP({ code: null, output, error: e.message }));
    child.on('close', (code) => {
      emit(pending.out); emit(pending.err);
      if (logged > maxLines) opts.log?.(`[${label}] … ${logged - maxLines} weitere Zeilen unterdrückt`);
      resolveP({ code, output, error: null });
    });
  });
}

// ---------------------------------------------------------------- Tools finden

async function isFile(p: string): Promise<boolean> {
  try { return (await stat(p)).isFile(); } catch { return false; }
}

async function isExecutable(p: string): Promise<boolean> {
  if (!(await isFile(p))) return false;
  if (IS_WIN) return true;
  try { await access(p, fsc.X_OK); return true; } catch { return false; }
}

function projectRoot(): string {
  return resolve(dirname(fileURLToPath(import.meta.url)), '..');
}

async function searchDirs(names: string[], dirs: string[]): Promise<string | null> {
  const exts = IS_WIN ? ['.exe', '.com', ''] : [''];
  for (const d of dirs) {
    if (!d) continue;
    for (const n of names) {
      for (const e of exts) {
        const p = join(d, n + e);
        if (await isExecutable(p)) return p;
      }
    }
  }
  return null;
}

function pathDirs(): string[] {
  return (process.env.PATH ?? process.env.Path ?? '').split(delimiter).map((s) => s.trim().replace(/^"|"$/g, '')).filter(Boolean);
}

export async function findTools(paths: ToolPaths): Promise<FoundTools> {
  const bundled = join(projectRoot(), 'tools');
  const bundledDirs = [bundled, join(bundled, 'par2'), join(bundled, '7zip'), join(bundled, '7z'), join(bundled, 'unrar')];
  const pf = [process.env.ProgramFiles, process.env['ProgramFiles(x86)'], process.env.ProgramW6432].filter((s): s is string => !!s);
  // Homebrew unter Linux (z. B. Bazzite) liegt nicht im PATH, wenn NeoBinz aus dem Menü startet
  const unixExtra = IS_WIN ? [] : ['/usr/local/bin', '/usr/bin', '/opt/homebrew/bin', '/home/linuxbrew/.linuxbrew/bin', '/snap/bin', ...(process.env.HOME ? [join(process.env.HOME, '.linuxbrew', 'bin')] : [])];

  async function one(configured: string, names: string[], extra: string[]): Promise<string | null> {
    const c = (configured ?? '').trim();
    if (c) {
      if (await isFile(c)) return c;
      // Konfigurierter Ordner statt Datei?
      const inDir = await searchDirs(names, [c]);
      if (inDir) return inDir;
    }
    return (await searchDirs(names, bundledDirs)) ?? (await searchDirs(names, pathDirs())) ?? (await searchDirs(names, extra));
  }

  const [par2, sevenZip, unrar] = await Promise.all([
    one(paths?.par2 ?? '', ['par2', 'par2cmdline-turbo', 'par2cmdline'], [...pf.map((p) => join(p, 'par2cmdline')), ...pf.map((p) => join(p, 'par2cmdline-turbo')), ...unixExtra]),
    one(paths?.sevenZip ?? '', ['7z', '7zz', '7za', '7zr'], [...pf.map((p) => join(p, '7-Zip')), ...unixExtra]),
    one(paths?.unrar ?? '', ['unrar', 'UnRAR', 'unrar-free'], [...pf.map((p) => join(p, 'WinRAR')), ...unixExtra]),
  ]);
  return { par2, sevenZip, unrar };
}

// ---------------------------------------------------------------- par2: Fähigkeiten & Argumente

export interface Par2Caps { threads: boolean; fileThreads: boolean; memory: boolean; version: string }

const capsCache = new Map<string, Promise<Par2Caps>>();

/** Erkennt (einmalig je Binärdatei), ob par2 -t / -T / -m versteht. */
export function detectPar2Caps(par2: string): Promise<Par2Caps> {
  let p = capsCache.get(par2);
  if (!p) {
    p = (async () => {
      const v = await runTool(par2, ['-V']);
      const h = await runTool(par2, ['-h']);
      return parseCaps(`${v.output}\n`, `${h.output}\n`);
    })();
    capsCache.set(par2, p);
  }
  return p;
}

export function clearPar2CapsCache(): void { capsCache.clear(); }

/** Reine Auswertung der Ausgaben von `par2 -V` und `par2 -h`. */
export function parseCaps(versionOut: string, helpOut: string): Par2Caps {
  const turbo = /turbo/i.test(versionOut) || /turbo/i.test(helpOut);
  const m = /version\s+(\d+)\.(\d+)/i.exec(versionOut);
  const major = m ? Number(m[1]) : 0;
  const minor = m ? Number(m[2]) : 0;
  const recent = major > 0 || minor >= 8;
  return {
    threads: /-t<n>/.test(helpOut) || turbo || recent,
    fileThreads: /-T<n>/.test(helpOut) || (turbo && major >= 1),
    memory: /-m<n>/.test(helpOut) || turbo,
    version: (versionOut.split(/\r?\n/).find((l) => l.trim()) ?? '').trim(),
  };
}

export function buildPar2Args(caps: Par2Caps, mode: 'v' | 'r', file: string, env: { cores?: number; freeMem?: number } = {}): string[] {
  const cores = Math.max(1, env.cores ?? os.availableParallelism());
  const free = env.freeMem ?? os.freemem();
  const args: string[] = [mode]; // ohne -q: par2 meldet Fortschritt in %
  if (caps.threads) args.push(`-t${cores}`);
  if (caps.fileThreads) args.push(`-T${Math.min(cores, 8)}`);
  if (caps.memory) {
    const mb = Math.min(4096, Math.floor(free / 4 / (1024 * 1024)));
    if (mb >= 64) args.push(`-m${mb}`);
  }
  args.push('--', file);
  return args;
}

export interface Par2Outcome { code: number | null; state: 'ok' | 'repairable' | 'impossible' | 'unknown'; text: string }

export function interpretPar2(code: number | null, output: string): Par2Outcome {
  let state: Par2Outcome['state'] = 'unknown';
  if (code === 0) state = 'ok';
  else if (/repair is not possible/i.test(output) || code === 2) state = 'impossible';
  else if (/repair is required/i.test(output) || code === 1) state = 'repairable';
  return { code, state, text: output };
}

// ---------------------------------------------------------------- Archive erkennen

/** Liefert die ersten Volumes aller erkannten Archive (Reihenfolge wie Eingabe, ohne Duplikate). */
export function findFirstVolumes(fileNames: string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const n of fileNames) {
    const l = n.toLowerCase();
    let first = false;
    if (/\.part0*1\.rar$/.test(l)) first = true;
    else if (/\.part\d+\.rar$/.test(l)) first = false;
    else if (/\.rar$/.test(l)) first = true;
    else if (/\.7z\.0*1$/.test(l) || /\.7z$/.test(l)) first = true;
    else if (/\.zip\.0*1$/.test(l) || /\.zip$/.test(l)) first = true;
    if (first && !seen.has(n)) { seen.add(n); out.push(n); }
  }
  return out;
}

/** Alle Dateien, die zu dem Archiv mit dem ersten Volume `first` gehören. */
export function volumesOf(first: string, fileNames: string[]): string[] {
  const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const l = first.toLowerCase();
  let re: RegExp;
  let m: RegExpExecArray | null;
  if ((m = /^(.*)\.part0*1\.rar$/.exec(l))) re = new RegExp(`^${esc(m[1])}(\\.part\\d+\\.rar|\\.rar|\\.r\\d{2,})$`);
  else if ((m = /^(.*)\.rar$/.exec(l))) re = new RegExp(`^${esc(m[1])}(\\.rar|\\.r\\d{2,}|\\.part\\d+\\.rar)$`);
  else if ((m = /^(.*\.7z)(\.0*1)?$/.exec(l))) re = new RegExp(`^${esc(m[1])}(\\.\\d+)?$`);
  else if ((m = /^(.*\.zip)(\.0*1)?$/.exec(l))) re = new RegExp(`^${esc(m[1])}(\\.\\d+)?$`);
  else return [first];
  return fileNames.filter((n) => re.test(n.toLowerCase()));
}

// ---------------------------------------------------------------- Dateisystem-Helfer

async function listFilesRecursive(root: string): Promise<string[]> {
  const out: string[] = [];
  async function walk(d: string): Promise<void> {
    let entries;
    try { entries = await readdir(d, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const p = join(d, e.name);
      if (e.isDirectory()) await walk(p);
      else out.push(p);
    }
  }
  await walk(root);
  return out;
}

async function pathExists(p: string): Promise<boolean> {
  try { await lstat(p); return true; } catch { return false; }
}

async function moveFile(from: string, to: string): Promise<void> {
  try {
    await rename(from, to);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'EXDEV') {
      await copyFile(from, to);
      await unlink(from);
    } else throw e;
  }
}

async function uniqueName(dir: string, name: string): Promise<string> {
  if (!(await pathExists(join(dir, name)))) return name;
  const ext = extname(name);
  const stem = ext ? name.slice(0, -ext.length) : name;
  for (let i = 1; i < 1000; i++) {
    const n = `${stem} (${i})${ext}`;
    if (!(await pathExists(join(dir, n)))) return n;
  }
  return `${stem}-${randomBytes(3).toString('hex')}${ext}`;
}

function samePath(a: string, b: string): boolean {
  const x = resolve(a), y = resolve(b);
  return IS_WIN ? x.toLowerCase() === y.toLowerCase() : x === y;
}

function isInside(root: string, p: string): boolean {
  const rel = relative(root, p);
  if (rel === '') return true;
  return !rel.startsWith('..' + sep) && rel !== '..' && !isAbsolute(rel);
}

/**
 * Path-Traversal-Schutz: jeder Eintrag unter targetDir muss real innerhalb von targetDir liegen
 * (Symlinks/Junctions werden aufgelöst). Verstöße werden gelöscht und geloggt.
 */
export async function removeEscapingEntries(targetDir: string, log: (m: string) => void): Promise<string[]> {
  const bad: string[] = [];
  let rootReal: string;
  try { rootReal = await realpath(targetDir); } catch { return bad; }
  async function walk(d: string): Promise<void> {
    let entries;
    try { entries = await readdir(d, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const p = join(d, e.name);
      let real: string;
      try { real = await realpath(p); } catch { real = ''; }
      const st = await lstat(p).catch(() => null);
      if (!st) continue;
      if (st.isSymbolicLink() || real === '' || !isInside(rootReal, real)) {
        bad.push(p);
        log(`Sicherheitswarnung: unzulässiger Pfad aus Archiv entfernt: ${p}`);
        // Symlink/Junction nur selbst entfernen, niemals das Ziel
        if (st.isSymbolicLink()) await unlink(p).catch(() => rmdir(p)).catch(() => {});
        else await rm(p, { recursive: true, force: true }).catch(() => {});
        continue;
      }
      if (st.isDirectory()) await walk(p);
    }
  }
  await walk(targetDir);
  return bad;
}

async function stripRoot(targetDir: string, log: (m: string) => void): Promise<boolean> {
  const entries = await readdir(targetDir, { withFileTypes: true });
  if (entries.length !== 1 || !entries[0].isDirectory()) return false;
  const root = join(targetDir, entries[0].name);
  const tmp = join(targetDir, `.neobinz-strip-${randomBytes(4).toString('hex')}`);
  await rename(root, tmp);
  for (const e of await readdir(tmp)) await rename(join(tmp, e), join(targetDir, e));
  await rm(tmp, { recursive: true, force: true });
  log(`Wurzelordner entfernt: ${entries[0].name}`);
  return true;
}

// ---------------------------------------------------------------- Entpacken

const WRONG_PW = /wrong password|incorrect password|password is incorrect|falsches passwort|enter password/i;

export interface ExtractAttempt { ok: boolean; wrongPassword: boolean; detail: string }

async function extractOne(archive: string, outDir: string, password: string | null, tools: FoundTools, log: (m: string) => void, onPct: (pct: number) => void = () => {}): Promise<ExtractAttempt> {
  const onOutput = (c: string) => { const v = percentIn(c); if (v !== null) onPct(v); };
  await mkdir(outDir, { recursive: true });
  const pw = password && password.length > 0 ? `-p${password}` : '-p-';
  let last: ExtractAttempt = { ok: false, wrongPassword: false, detail: 'Kein Entpacker (7-Zip/unrar) gefunden' };
  const isRar = /\.(rar|r\d{2,})$/i.test(archive);

  if (tools.sevenZip) {
    const r = await runTool(tools.sevenZip, ['x', '-y', '-mmt=on', '-bsp1', pw, `-o${outDir}`, '--', archive], { label: '7z', log, onOutput });
    const wrong = WRONG_PW.test(r.output) && r.code !== 0;
    if (r.code === 0 || r.code === 1) return { ok: true, wrongPassword: false, detail: r.code === 1 ? 'mit Warnungen' : '' };
    last = { ok: false, wrongPassword: wrong, detail: r.error ?? tail(r.output) };
    if (wrong) return last;
  }
  if (tools.unrar && (isRar || !tools.sevenZip)) {
    const r = await runTool(tools.unrar, ['x', '-y', '-o+', pw, archive, outDir.endsWith(sep) ? outDir : outDir + sep], { label: 'unrar', log, onOutput });
    const wrong = WRONG_PW.test(r.output) && r.code !== 0;
    if (r.code === 0) return { ok: true, wrongPassword: false, detail: '' };
    last = { ok: false, wrongPassword: wrong, detail: r.error ?? tail(r.output) };
  }
  return last;
}

function tail(s: string): string {
  const lines = s.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  return lines.slice(-2).join(' | ').slice(0, 300);
}

// ---------------------------------------------------------------- Skript

/** Quote-bewusste Zerlegung einer Befehlszeile (ohne Shell). Unterstützt "…", '…' und \" . */
export function splitCommandLine(line: string): string[] {
  const out: string[] = [];
  let cur = '';
  let has = false;
  let q: string | null = null;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (q) {
      if (c === q) q = null;
      else if (c === '\\' && q === '"' && line[i + 1] === '"') { cur += '"'; i++; }
      else cur += c;
    } else if (c === '"' || c === "'") { q = c; has = true; }
    else if (/\s/.test(c)) {
      if (has || cur) { out.push(cur); cur = ''; has = false; }
    } else cur += c;
  }
  if (has || cur) out.push(cur);
  return out;
}

async function runScript(script: string, vars: { dir: string; name: string; status: string }, log: (m: string) => void): Promise<{ ok: boolean; note: string }> {
  const parts = splitCommandLine(script.trim());
  if (parts.length === 0) return { ok: true, note: '' };
  const sub = (s: string, clean: boolean) => s.replace(/\{(dir|name|status)\}/g, (_m, k: 'dir' | 'name' | 'status') => {
    const v = vars[k];
    return clean ? v.replace(/[&|<>^%"!]/g, '_') : v;
  });
  let cmd = parts[0];
  let args = parts.slice(1);
  if (IS_WIN && /\.(cmd|bat)$/i.test(cmd)) {
    // .cmd/.bat brauchen cmd.exe; Werte werden dafür von Shell-Sonderzeichen befreit
    args = ['/d', '/c', 'call', cmd, ...args.map((a) => sub(a, true))];
    cmd = process.env.ComSpec || 'cmd.exe';
  } else {
    args = args.map((a) => sub(a, false));
    cmd = sub(cmd, false);
  }
  const r = await runTool(cmd, args, { label: 'Skript', log, cwd: vars.dir });
  if (r.error) return { ok: false, note: `Skript nicht startbar: ${r.error}` };
  if (r.code !== 0) return { ok: false, note: `Skript endete mit Code ${r.code}` };
  return { ok: true, note: '' };
}

// ---------------------------------------------------------------- Hauptablauf

async function topFiles(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true });
  return entries.filter((e) => e.isFile()).map((e) => e.name);
}

async function findPar2Files(dir: string): Promise<string[]> {
  const files = await topFiles(dir);
  const out: string[] = [];
  for (const f of files) {
    if (/\.par2$/i.test(f)) out.push(f);
    else if (!/\.[A-Za-z0-9]{1,5}$/.test(f) && (await isPar2File(join(dir, f)))) out.push(f);
  }
  return out;
}

async function pickMainPar2(dir: string, par2s: string[]): Promise<string | null> {
  if (par2s.length === 0) return null;
  const plain = par2s.filter((f) => !/\.vol\d+\+\d+\.par2$/i.test(f));
  const pool = plain.length > 0 ? plain : par2s;
  let best = pool[0];
  let bestSize = Infinity;
  for (const f of pool) {
    const s = (await stat(join(dir, f))).size;
    if (s < bestSize) { best = f; bestSize = s; }
  }
  return best;
}

/**
 * true, wenn jede Datei aus dem par2-Index schon mit vollständiger MD5 bestätigt wurde und noch
 * unverändert (gleiche Größe) im Ordner liegt – dann wäre ein par2-Lauf nur ein zweites Lesen aller Daten.
 */
export async function allVerifiedByMd5(dir: string, mainPar2: string, verified: string[] | undefined): Promise<boolean> {
  if (!verified?.length) return false;
  let entries: Par2FileEntry[];
  try { entries = parsePar2File(mainPar2).files; } catch { return false; }
  if (!entries.length) return false;
  const ok = new Set(verified.map((n) => n.toLowerCase()));
  for (const e of entries) {
    if (!ok.has(e.name.toLowerCase())) return false;
    try { if ((await stat(join(dir, e.name))).size !== e.size) return false; } catch { return false; }
  }
  return true;
}

export async function runPostProcess(job: PostJob, cfg: PostConfig, tools: FoundTools,
  log: (m: string) => void, onStage: (s: PostStage) => void,
  onProgress: (pct: number | null, detail?: string) => void = () => {}): Promise<PostResult> {
  const result: PostResult = { ok: false, message: '', finalDir: job.dir, renamed: [], repaired: false, par2Verified: false, extracted: [] };
  const notes: string[] = [];
  const dir = job.dir;
  const target = job.targetDir;
  let repairBackupsBefore = new Set<string>();

  const finish = async (ok: boolean, message: string): Promise<PostResult> => {
    result.ok = ok;
    result.message = message;
    if (cfg.script && cfg.script.trim()) {
      onStage('script');
      try {
        const s = await runScript(cfg.script, { dir: result.finalDir, name: job.name, status: ok ? 'ok' : 'failed' }, log);
        if (!s.ok) { log(s.note); result.message += ` (${s.note})`; }
      } catch (e) {
        log(`Skriptfehler: ${(e as Error).message}`);
      }
    }
    return result;
  };

  try {
    if (!(await pathExists(dir))) return await finish(false, 'Download-Ordner nicht gefunden');

    // 1) Deobfuskierung
    onStage('deobfuscate');
    try {
      result.renamed = await deobfuscate(dir, log);
      if (result.renamed.length) notes.push(`${result.renamed.length} Datei(en) umbenannt`);
    } catch (e) {
      log(`Deobfuskierung fehlgeschlagen: ${(e as Error).message}`);
    }

    // 2) par2
    const par2s = await findPar2Files(dir);
    const main = await pickMainPar2(dir, par2s);
    if (cfg.par2 && main) {
      if (!tools.par2) {
        log('par2 nicht gefunden – Prüfung übersprungen');
        notes.push('par2 nicht gefunden, Prüfung übersprungen');
      } else {
        const caps = await detectPar2Caps(tools.par2);
        log(`par2: ${caps.version || 'Version unbekannt'} (Threads: ${caps.threads ? os.availableParallelism() : 'nein'}, Dateien parallel: ${caps.fileThreads ? 'ja' : 'nein'})`);
        const mainPath = join(dir, main);
        if (await allVerifiedByMd5(dir, mainPath, job.verifiedFiles)) {
          log('par2: alle Dateien wurden schon vollständig per MD5 gegen den par2-Index bestätigt – zweite Prüfung übersprungen');
          notes.push('per MD5 geprüft');
          result.par2Verified = true;
        } else {
          onStage('verify');
          repairBackupsBefore = new Set(await topFiles(dir));
          const v = await runTool(tools.par2, buildPar2Args(caps, 'v', mainPath), { cwd: dir, label: 'par2', log, onOutput: par2ProgressParser(onProgress) });
          if (v.error) {
            log(`par2 nicht startbar: ${v.error}`);
            return await finish(false, `par2 nicht startbar: ${v.error}`);
          }
          const vo = interpretPar2(v.code, v.output);
          if (vo.state === 'ok') { notes.push('par2 geprüft'); result.par2Verified = true; }
          else if (vo.state === 'impossible') {
            return await finish(false, 'Reparatur nicht möglich: zu viele Blöcke fehlen oder sind beschädigt');
          } else {
            onStage('repair');
            const r = await runTool(tools.par2, buildPar2Args(caps, 'r', mainPath), { cwd: dir, label: 'par2', log, onOutput: par2ProgressParser(onProgress) });
            if (r.code !== 0) {
              const ro = interpretPar2(r.code, r.output);
              return await finish(false, ro.state === 'impossible' ? 'Reparatur nicht möglich: zu viele Blöcke fehlen oder sind beschädigt' : `par2-Reparatur fehlgeschlagen (Code ${r.code})`);
            }
            result.repaired = true;
            result.par2Verified = true;
            notes.push('repariert');
          }
        }
      }
    } else if (cfg.par2 && !main) {
      log('Keine par2-Dateien vorhanden – Prüfung übersprungen');
    }

    // 3) Entpacken oder verschieben
    const remaining = await topFiles(dir);
    const firsts = cfg.extract ? findFirstVolumes(remaining) : [];
    await mkdir(target, { recursive: true });
    const sameDir = samePath(dir, target);
    const archiveFiles = new Set<string>();
    /**
     * Lose Dateien ins Ziel verschieben (gleiche Regel mit und ohne Archive): alles außer Volumes der
     * entpackten Archive, par2-Dateien, Reparatur-Sicherungen (datei.1 …) und .neobinz-part-Dateien.
     */
    const moveLoose = async (): Promise<number> => {
      let moved = 0;
      for (const f of remaining) {
        if (archiveFiles.has(f) || par2s.includes(f) || f.endsWith('.neobinz-part')) continue;
        if (repairBackupsBefore.size > 0 && /\.\d+$/.test(f) && !repairBackupsBefore.has(f) && remaining.includes(f.replace(/\.\d+$/, ''))) continue; // par2-Sicherungskopie
        if (!(await pathExists(join(dir, f)))) continue;
        const name = await uniqueName(target, f);
        await moveFile(join(dir, f), join(target, name));
        moved++;
      }
      return moved;
    };

    if (firsts.length > 0) {
      onStage('extract');
      const before = new Set(await listFilesRecursive(target));
      // Vorab: reicht der Platz im Zielordner ungefähr für den Inhalt der Archive?
      const archiveSize = (await Promise.all(firsts.flatMap((f) => volumesOf(f, remaining)).map((v) => stat(join(dir, v)).then((x) => x.size, () => 0)))).reduce((a, b) => a + b, 0);
      const vol = await volumeInfo(target);
      if (vol && archiveSize > vol.free) log(`Warnung: Zum Entpacken werden ca. ${fmtSize(archiveSize)} gebraucht, frei sind nur ${fmtSize(vol.free)} – das Entpacken kann scheitern.`);
      for (let ai = 0; ai < firsts.length; ai++) {
        const first = firsts[ai];
        log(`Entpacke ${first} …`);
        const label = firsts.length > 1 ? `Entpacke ${first} (${ai + 1} von ${firsts.length})` : `Entpacke ${first}`;
        onProgress((ai / firsts.length) * 100, label);
        const a = await extractOne(join(dir, first), target, job.password, tools, log, (v) => onProgress(((ai + v / 100) / firsts.length) * 100, label));
        if (!a.ok) {
          const full = await diskFullHint(target, a.detail);
          const msg = a.wrongPassword ? 'Falsches Passwort' : full ?? `Entpacken fehlgeschlagen: ${first}${a.detail ? ` (${a.detail})` : ''}`;
          result.finalDir = dir;
          return await finish(false, msg);
        }
        result.extracted.push(first);
        for (const v of volumesOf(first, remaining)) archiveFiles.add(v);
      }
      // Ein Durchgang für verschachtelte Archive
      const after = await listFilesRecursive(target);
      const fresh = after.filter((p) => !before.has(p));
      const byDir = new Map<string, string[]>();
      for (const p of fresh) {
        const l = byDir.get(dirname(p)) ?? [];
        l.push(basename(p));
        byDir.set(dirname(p), l);
      }
      const nestedDone: string[] = [];
      for (const [d, names] of byDir) {
        for (const nf of findFirstVolumes(names)) {
          log(`Entpacke verschachteltes Archiv ${nf} …`);
          const a = await extractOne(join(d, nf), d, job.password, tools, log);
          if (!a.ok) {
            const msg = a.wrongPassword ? 'Falsches Passwort (verschachteltes Archiv)' : `Entpacken fehlgeschlagen: ${nf}${a.detail ? ` (${a.detail})` : ''}`;
            return await finish(false, msg);
          }
          result.extracted.push(nf);
          for (const v of volumesOf(nf, names)) nestedDone.push(join(d, v));
        }
      }
      const bad = await removeEscapingEntries(target, log);
      if (bad.length > 0) {
        return await finish(false, `Entpacken abgebrochen: ${bad.length} unzulässige(r) Pfad(e) im Archiv entfernt`);
      }
      // verschachtelte Archive (Zwischenprodukte) nach Erfolg löschen
      if (cfg.deleteArchives) for (const p of nestedDone) await rm(p, { force: true }).catch(() => {});
      if (cfg.stripRootFolder) { try { await stripRoot(target, log); } catch (e) { log(`Wurzelordner nicht entfernt: ${(e as Error).message}`); } }
      // Lose Dateien neben den Archiven (z. B. movie.mkv neben subs.7z, nfo) ebenfalls ins Ziel – erst danach wird aufgeräumt
      if (!sameDir) await moveLoose();
      result.finalDir = target;
      notes.push(`${result.extracted.length} Archiv(e) entpackt`);
    } else if (!sameDir) {
      // Keine Archive: Dateien (außer par2) ins Ziel verschieben
      const moved = await moveLoose();
      result.finalDir = target;
      notes.push(`${moved} Datei(en) verschoben`);
    } else {
      result.finalDir = dir;
    }

    // 4) Aufräumen (nur bei Erfolg)
    onStage('cleanup');
    // Unfertige Dateien oder fehlende Artikel ohne par2-Bestätigung: nichts löschen – die Quellen
    // (par2, Archive, .neobinz-part) werden für einen neuen Versuch bzw. eine Reparatur noch gebraucht.
    if (job.unfinishedFiles || (job.missingArticles && !result.par2Verified)) {
      log(job.unfinishedFiles
        ? 'Aufräumen übersprungen: nicht alle Dateien konnten fertiggestellt werden – Download-Ordner bleibt erhalten'
        : 'Aufräumen übersprungen: es fehlen Artikel und par2 konnte das Ergebnis nicht bestätigen – Download-Ordner bleibt erhalten');
      if (!sameDir) {
        const left = await readdir(dir).catch(() => ['x']);
        if (left.length === 0) await rmdir(dir).catch(() => {});
      }
      return await finish(true, notes.length ? `Fertig: ${notes.join(', ')}` : 'Fertig');
    }
    if (cfg.deleteArchives) for (const f of archiveFiles) await rm(join(dir, f), { force: true }).catch((e) => log(`Löschen fehlgeschlagen: ${f} (${(e as Error).message})`));
    if (cfg.deletePar2 && par2s.length > 0) for (const f of par2s) await rm(join(dir, f), { force: true }).catch(() => {});
    // par2-Reparatur hinterlässt Sicherungen (datei.1) – nach Erfolg entfernen
    if (result.repaired && !sameDir) {
      for (const f of await topFiles(dir).catch(() => [] as string[])) {
        if (/\.\d+$/.test(f) && !repairBackupsBefore.has(f)) await rm(join(dir, f), { force: true }).catch(() => {});
      }
    }
    if (!sameDir && cfg.cleanupAll && !isWithin(target, dir)) {
      // Option „alles aufräumen“: auch nfo, sfv, par2, Archive und sonstige Reste löschen
      const rest = await listFilesRecursive(dir).catch(() => [] as string[]);
      await rm(dir, { recursive: true, force: true }).catch((e) => log(`Aufräumen fehlgeschlagen: ${(e as Error).message}`));
      if (rest.length) log(`Download-Ordner aufgeräumt: ${rest.length} übrige Datei(en) gelöscht`);
    } else if (!sameDir) {
      // leeren Download-Ordner aufräumen
      const left = await readdir(dir).catch(() => ['x']);
      if (left.length === 0) await rmdir(dir).catch(() => {});
    }

    return await finish(true, notes.length ? `Fertig: ${notes.join(', ')}` : 'Fertig');
  } catch (e) {
    log(`Nachbearbeitung fehlgeschlagen: ${(e as Error).stack ?? (e as Error).message}`);
    return await finish(false, `Nachbearbeitung fehlgeschlagen: ${(e as Error).message}`);
  }
}
