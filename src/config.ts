import { promises as fs } from 'node:fs';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, dirname } from 'node:path';
import { randomBytes } from 'node:crypto';
import type { Config, ServerConfig, IndexerConfig } from './types.ts';
import { id } from './util.ts';

/** Datenordner: NEOBINZ_HOME, sonst %APPDATA%\NeoBinz bzw. ~/.config/neobinz */
export function dataDir(): string {
  if (process.env.NEOBINZ_HOME) return process.env.NEOBINZ_HOME;
  if (process.platform === 'win32') {
    return join(process.env.APPDATA || join(homedir(), 'AppData', 'Roaming'), 'NeoBinz');
  }
  return join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'neobinz');
}

export function defaultConfig(): Config {
  const base = join(homedir(), 'Downloads', 'NeoBinz');
  return {
    servers: [],
    indexers: [],
    downloadDir: join(base, 'unfertig'),
    completeDir: join(base, 'fertig'),
    watchDir: '',
    speedLimitBps: 0,
    minFreeSpaceMB: 1024,
    post: {
      par2: true,
      extract: true,
      deleteArchives: true,
      deletePar2: true,
      cleanupAll: false,
      stripRootFolder: false,
      script: '',
    },
    tools: { par2: '', sevenZip: '', unrar: '' },
    ui: {
      language: 'de',
      host: '127.0.0.1',
      port: 6790,
      apiKey: randomBytes(16).toString('hex'),
      openWindow: true,
    },
  };
}

export function normalizeIndexer(s: Partial<IndexerConfig>): IndexerConfig {
  const type = s.type === 'newznab' ? 'newznab' : 'treasuremaps';
  let url = String(s.url ?? '').trim();
  if (!url && type === 'treasuremaps') url = 'https://treasure-maps.com';
  if (url && !/^https?:\/\//i.test(url)) url = `https://${url}`;
  return {
    id: typeof s.id === 'string' && s.id ? s.id : id(),
    name: String(s.name ?? '').trim().slice(0, 100) || (type === 'treasuremaps' ? 'Treasure-Maps' : 'Indexer'),
    type,
    url,
    apiKey: String(s.apiKey ?? '').trim(),
    enabled: s.enabled !== false,
  };
}

export function normalizeServer(s: Partial<ServerConfig>): ServerConfig {
  const ssl = s.ssl !== false;
  return {
    id: typeof s.id === 'string' && s.id ? s.id : id(),
    name: String(s.name ?? s.host ?? 'Server').slice(0, 100),
    host: String(s.host ?? '').trim(),
    port: clampInt(s.port, 1, 65535, ssl ? 563 : 119),
    ssl,
    rejectUnauthorized: s.rejectUnauthorized !== false,
    username: String(s.username ?? ''),
    password: String(s.password ?? ''),
    connections: clampInt(s.connections, 1, 100, 10),
    priority: clampInt(s.priority, 0, 99, 0),
    enabled: s.enabled !== false,
  };
}

function clampInt(v: unknown, min: number, max: number, def: number): number {
  const n = Number(v);
  if (!Number.isFinite(n)) return def;
  return Math.min(max, Math.max(min, Math.round(n)));
}

/** Führt eine (teilweise) Konfiguration mit den Standardwerten zusammen und prüft Werte. */
export function normalizeConfig(input: any, base: Config = defaultConfig()): Config {
  const c = input && typeof input === 'object' ? input : {};
  const str = (v: unknown, d: string) => (typeof v === 'string' ? v : d);
  const bool = (v: unknown, d: boolean) => (typeof v === 'boolean' ? v : d);
  return {
    servers: Array.isArray(c.servers) ? c.servers.map(normalizeServer).filter((s: ServerConfig) => s.host) : base.servers,
    indexers: Array.isArray(c.indexers) ? c.indexers.map(normalizeIndexer) : (base.indexers ?? []),
    downloadDir: str(c.downloadDir, base.downloadDir) || base.downloadDir,
    completeDir: str(c.completeDir, base.completeDir) || base.completeDir,
    watchDir: str(c.watchDir, base.watchDir),
    speedLimitBps: clampInt(c.speedLimitBps, 0, Number.MAX_SAFE_INTEGER, base.speedLimitBps),
    minFreeSpaceMB: clampInt(c.minFreeSpaceMB, 0, 10_000_000, base.minFreeSpaceMB),
    post: {
      par2: bool(c.post?.par2, base.post.par2),
      extract: bool(c.post?.extract, base.post.extract),
      deleteArchives: bool(c.post?.deleteArchives, base.post.deleteArchives),
      deletePar2: bool(c.post?.deletePar2, base.post.deletePar2),
      cleanupAll: bool(c.post?.cleanupAll, base.post.cleanupAll ?? false),
      stripRootFolder: bool(c.post?.stripRootFolder, base.post.stripRootFolder),
      script: str(c.post?.script, base.post.script),
    },
    tools: {
      par2: str(c.tools?.par2, base.tools.par2),
      sevenZip: str(c.tools?.sevenZip, base.tools.sevenZip),
      unrar: str(c.tools?.unrar, base.tools.unrar),
    },
    ui: {
      language: c.ui?.language === 'en' ? 'en' : c.ui?.language === 'de' ? 'de' : base.ui.language,
      host: str(c.ui?.host, base.ui.host) || '127.0.0.1',
      port: clampInt(c.ui?.port, 1, 65535, base.ui.port),
      apiKey: /^[A-Za-z0-9]{16,64}$/.test(c.ui?.apiKey ?? '') ? c.ui.apiKey : base.ui.apiKey,
      openWindow: bool(c.ui?.openWindow, base.ui.openWindow),
    },
  };
}

export function configPath(): string {
  return join(dataDir(), 'config.json');
}

/**
 * Erster Start (nur dann Alt.Binz-Einstellungen übernehmen)? Nicht, wenn nur `config.json` fehlt bzw.
 * kaputt ist, aber `config.json.bak` existiert – dann ist das ein unterbrochenes Speichern.
 */
export function isFirstRun(): boolean {
  const p = configPath();
  return !existsSync(p) && !existsSync(p + '.bak');
}

export async function loadConfig(): Promise<Config> {
  const p = configPath();
  if (!existsSync(p) && existsSync(p + '.bak')) {
    // Absturz zwischen „alte Datei → .bak“ und „tmp → Datei“: die Sicherung ist der letzte Stand
    try { return normalizeConfig(JSON.parse(await fs.readFile(p + '.bak', 'utf8'))); } catch { /* weiter mit Standard */ }
  }
  if (!existsSync(p)) {
    const c = defaultConfig();
    await saveConfig(c);
    return c;
  }
  try {
    return normalizeConfig(JSON.parse(await fs.readFile(p, 'utf8')));
  } catch {
    // Kaputte Datei nicht still überschreiben: sichern und mit Backup/Default weitermachen
    try {
      const bak = JSON.parse(await fs.readFile(p + '.bak', 'utf8'));
      await fs.copyFile(p, p + '.kaputt').catch(() => {});
      return normalizeConfig(bak);
    } catch {
      await fs.copyFile(p, p + '.kaputt').catch(() => {});
      return defaultConfig();
    }
  }
}

const writeChains = new Map<string, Promise<void>>();
let tmpSeq = 0;

/**
 * Atomar schreiben (tmp + rename), vorherige Version als .bak behalten.
 * Schreibvorgänge auf dieselbe Datei laufen nacheinander (sonst konnten sich zwei gleichzeitige
 * Speichervorgänge die temporäre Datei gegenseitig wegschnappen → ENOENT beim Umbenennen).
 */
export function writeJsonAtomic(p: string, data: unknown): Promise<void> {
  const text = JSON.stringify(data, null, 2); // Stand zum Zeitpunkt des Aufrufs
  const key = p.toLowerCase();
  const prev = writeChains.get(key) ?? Promise.resolve();
  const next = prev.catch(() => {}).then(async () => {
    await fs.mkdir(dirname(p), { recursive: true });
    const tmp = `${p}.${process.pid}.${++tmpSeq}.tmp`;
    try {
      // 1. tmp schreiben und auf die Platte bringen
      const fh = await fs.open(tmp, 'w');
      try {
        await fh.writeFile(text, 'utf8');
        await fh.sync();
      } finally {
        await fh.close();
      }
      // 2. bisherige Datei per rename zur Sicherung machen (kein copy: kann bei voller Platte die .bak kürzen)
      let backedUp = false;
      if (existsSync(p)) {
        await fs.rename(p, p + '.bak');
        backedUp = true;
      }
      try {
        await fs.rename(tmp, p);
      } catch (e) {
        // Sicherung zurück an ihren Platz, damit `p` nicht fehlt
        if (backedUp) await fs.rename(p + '.bak', p).catch(() => {});
        throw e;
      }
      await syncDir(dirname(p)); // Umbenennen dauerhaft machen (nicht unter Windows, Fehler ignoriert)
    } catch (e) {
      // 3. bei jedem Fehler keine halbe tmp-Datei liegen lassen
      await fs.rm(tmp, { force: true }).catch(() => {});
      throw e;
    }
  });
  writeChains.set(key, next);
  next.then(() => {}, () => {}).finally(() => { if (writeChains.get(key) === next) writeChains.delete(key); });
  return next;
}

/**
 * Datei dauerhaft und atomar schreiben: tmp-Datei, fsync, rename, unter Linux/macOS zusätzlich
 * fsync des Ordners (sonst kann ein Stromausfall das Umbenennen verlieren). Ohne .bak.
 */
export async function writeFileDurable(p: string, text: string): Promise<void> {
  const tmp = `${p}.${process.pid}.${++tmpSeq}.tmp`;
  try {
    const fh = await fs.open(tmp, 'w');
    try {
      await fh.writeFile(text, 'utf8');
      await fh.sync();
    } finally {
      await fh.close();
    }
    await fs.rename(tmp, p);
  } catch (e) {
    await fs.rm(tmp, { force: true }).catch(() => {});
    throw e;
  }
  await syncDir(dirname(p));
}

/** fsync eines Ordners (nicht unter Windows; Fehler, etwa auf Dateisystemen ohne Unterstützung, werden ignoriert). */
export async function syncDir(dir: string): Promise<void> {
  if (process.platform === 'win32') return;
  try {
    const fh = await fs.open(dir, 'r');
    try { await fh.sync(); } finally { await fh.close(); }
  } catch { /* nicht unterstützt */ }
}

/** Reste abgebrochener Schreibvorgänge (`<name>.json.<pid>.<seq>.tmp`) im Datenordner löschen (nicht die des eigenen Prozesses). */
export async function removeStaleTmpFiles(dir: string = dataDir()): Promise<number> {
  let n = 0;
  let names: string[] = [];
  try { names = await fs.readdir(dir); } catch { return 0; }
  for (const name of names) {
    const m = /^.+\.json\.(\d+)\.\d+\.tmp$/.exec(name);
    if (!m || Number(m[1]) === process.pid) continue;
    await fs.rm(join(dir, name), { force: true }).then(() => { n++; }, () => {});
  }
  return n;
}

export async function saveConfig(c: Config): Promise<void> {
  await writeJsonAtomic(configPath(), c);
}
