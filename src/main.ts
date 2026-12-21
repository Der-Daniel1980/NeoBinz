// NeoBinz – Einstiegspunkt.
//   node src/main.ts                 Dienst starten (+ App-Fenster)
//   node src/main.ts datei.nzb ...   NZBs hinzufügen (an laufende Instanz oder neu starten)
//   node src/main.ts --no-window     ohne Fenster (Server/Headless, z.B. Linux-Server)
//   node src/main.ts --register      .nzb-Dateien mit NeoBinz verknüpfen
//   node src/main.ts --mcp           MCP-Server (stdio) für KI-Assistenten wie Claude
import { promises as fs, existsSync, mkdirSync, readFileSync, statSync, unlinkSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { join, resolve, basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig, saveConfig, dataDir, defaultConfig, isFirstRun } from './config.ts';
import { importAltBinz } from './altbinz-import.ts';
import { ensureBundledNzbMonkey } from './integration.ts';
import { Engine, VERSION } from './engine.ts';
import { startHttpServer } from './server.ts';
import { findUnixBrowser, tidyWindowProfile, windowArgs, type WindowBrowser } from './window.ts';
import { registerNzbHandler } from './integration.ts';
import { runMcpServer, spawnDetached } from './mcp.ts';
import type { Config } from './types.ts';

const ROOT = fileURLToPath(new URL('..', import.meta.url));

/** Startfehler ausgeben und für den Windows-Starter (NeoBinz.exe) in startfehler.txt ablegen. */
async function fatal(msg: string): Promise<never> {
  console.error(msg);
  try {
    await fs.mkdir(dataDir(), { recursive: true });
    await fs.writeFile(join(dataDir(), 'startfehler.txt'), msg, 'utf8');
  } catch { /* egal */ }
  process.exit(1);
}

function launcher(): { command: string; args: string[] } {
  // Installierte Version (Windows): <Programmordner>\NeoBinz.exe startet runtime\node.exe ohne Konsole
  const installedExe = join(ROOT, '..', 'NeoBinz.exe');
  if (process.platform === 'win32' && existsSync(installedExe)) return { command: resolve(installedExe), args: [] };
  // Installierte Version (Linux .deb oder tar.gz): <Programmordner>/neobinz startet runtime/bin/node
  const installedSh = join(ROOT, '..', 'neobinz');
  if (process.platform !== 'win32' && existsSync(join(ROOT, '..', 'runtime', 'bin', 'node')) && existsSync(installedSh)) return { command: resolve(installedSh), args: [] };
  if (process.platform === 'win32') {
    // Über das VBS-Skript ohne Konsolenfenster starten
    return { command: 'wscript.exe', args: [join(ROOT, 'bin', 'neobinz-open.vbs')] };
  }
  return { command: join(ROOT, 'bin', 'neobinz.sh'), args: [] };
}

function baseUrl(cfg: Config): string {
  const h = cfg.ui.host === '0.0.0.0' || cfg.ui.host === '::' ? '127.0.0.1' : cfg.ui.host;
  return `http://${h.includes(':') ? `[${h}]` : h}:${cfg.ui.port}`;
}

async function ping(cfg: Config): Promise<boolean> {
  return (await pingInfo(cfg)) !== null;
}

const LOCK = () => join(dataDir(), 'neobinz.lock');

function pidAlive(pid: number): boolean {
  if (!pid || pid === process.pid) return false;
  try { process.kill(pid, 0); return true; } catch (e: any) { return e?.code === 'EPERM'; }
}

const LOCK_FRESH_MS = 90_000;

/** Sperre gültig = Prozess lebt UND die Datei wurde kürzlich erneuert (Herzschlag alle 30 s). */
async function lockHolder(): Promise<{ pid: number; valid: boolean } | null> {
  const [txt, st] = await Promise.all([fs.readFile(LOCK(), 'utf8').catch(() => null), fs.stat(LOCK()).catch(() => null)]);
  if (txt == null || !st) return null;
  const pid = Number(txt.trim());
  return { pid, valid: pidAlive(pid) && Date.now() - st.mtimeMs < LOCK_FRESH_MS };
}

/** Sperre atomar anlegen: PID erst in eine eigene Datei schreiben, dann per Hardlink einhängen (nie leer sichtbar). */
async function createLock(): Promise<'ok' | 'exists' | 'unsupported'> {
  const tmp = `${LOCK()}.${process.pid}.tmp`;
  try {
    await fs.writeFile(tmp, String(process.pid));
    try { await fs.link(tmp, LOCK()); return 'ok'; }
    catch (e: any) {
      if (e?.code === 'EEXIST') return 'exists';
      // Dateisystem ohne Hardlinks: exklusiv anlegen
      try { const h = await fs.open(LOCK(), 'wx'); await h.writeFile(String(process.pid)); await h.close(); return 'ok'; }
      catch (e2: any) { return e2?.code === 'EEXIST' ? 'exists' : 'unsupported'; }
    }
  } catch { return 'unsupported'; }
  finally { await fs.rm(tmp, { force: true }).catch(() => {}); }
}

/** true = diese Instanz darf laufen; false = eine andere läuft (bzw. startet gerade). */
async function acquireLock(cfg: Config): Promise<boolean> {
  await fs.mkdir(dataDir(), { recursive: true });
  for (let attempt = 0; attempt < 5; attempt++) {
    const r = await createLock();
    if (r === 'unsupported') return true; // Sperre nicht möglich (z. B. Rechte) – nicht am Start hindern
    if (r === 'ok') {
      const beat = setInterval(() => { const n = new Date(); fs.utimes(LOCK(), n, n).catch(() => {}); }, 30_000);
      beat.unref();
      process.on('exit', () => {
        try { if (readFileSync(LOCK(), 'utf8').trim() === String(process.pid)) unlinkSync(LOCK()); } catch { /* weg */ }
      });
      return true;
    }
    const holder = await lockHolder();
    if (!holder) continue; // gerade verschwunden – neu versuchen
    if (holder.valid) {
      // andere Instanz läuft oder startet gerade: bis zu 60 s auf ihre Antwort warten
      for (let i = 0; i < 120; i++) {
        if (await ping(cfg)) return false;
        await new Promise((r2) => setTimeout(r2, 500));
        const h = await lockHolder();
        if (!h || !h.valid) break;
      }
      if (await ping(cfg)) return false;
      const h = await lockHolder();
      if (h && h.valid) return false; // startet noch – nicht doppelt starten
    }
    // verwaiste Sperre (Absturz): nur entfernen, wenn sie noch dieselbe ist
    const again = await lockHolder();
    if (again && !again.valid && again.pid === holder.pid) await fs.rm(LOCK(), { force: true });
    await new Promise((r2) => setTimeout(r2, 50 + Math.random() * 200));
  }
  return !(await ping(cfg));
}

/** Port vor dem Laden der Warteschlange prüfen – belegt ihn schon eine NeoBinz-Instanz, gar nicht erst starten. */
async function portFree(cfg: Config): Promise<boolean> {
  const { createServer } = await import('node:net');
  return new Promise((r) => {
    const srv = createServer();
    srv.once('error', () => r(false));
    srv.listen(cfg.ui.port, cfg.ui.host, () => srv.close(() => r(true)));
  });
}

/** Antwort einer laufenden Instanz (inkl. Zahl offener Fenster) oder null. */
async function pingInfo(cfg: Config): Promise<{ windows: number } | null> {
  try {
    const r = await fetch(`${baseUrl(cfg)}/api/ping`, { signal: AbortSignal.timeout(1500) });
    const j = await r.json();
    return j?.app === 'neobinz' ? { windows: Number(j.windows) || 0 } : null;
  } catch {
    return null;
  }
}

/**
 * Es läuft schon eine Instanz: nur Dateien übergeben und das vorhandene Fenster nach vorne holen –
 * ein neues Fenster gibt es nur, wenn keins offen ist.
 */
async function handOver(cfg: Config, files: string[], noWindow: boolean): Promise<void> {
  if (files.length) await sendFiles(cfg, files);
  if (noWindow) return;
  const info = await pingInfo(cfg);
  if (info && info.windows > 0) {
    await fetch(`${baseUrl(cfg)}/api/focus`, { method: 'POST', headers: { 'X-NeoBinz': '1' }, signal: AbortSignal.timeout(1500) }).catch(() => {});
  } else {
    openWindow(baseUrl(cfg));
  }
}

async function sendFiles(cfg: Config, files: string[]): Promise<void> {
  for (const f of files) {
    try {
      const data = await fs.readFile(f);
      const r = await fetch(`${baseUrl(cfg)}/api/add?name=${encodeURIComponent(basename(f))}`, {
        method: 'POST', body: data, headers: { 'X-NeoBinz': '1', 'Content-Type': 'application/x-nzb' },
      });
      if (!r.ok) console.error(`${f}: ${(await r.json().catch(() => ({}))).error ?? r.status}`);
      else console.log(`Hinzugefügt: ${f}`);
    } catch (e: any) {
      console.error(`${f}: ${e?.message ?? e}`);
    }
  }
}

/** Öffnet die Oberfläche als App-Fenster (Edge/Chrome/Chromium/Brave, unter Linux auch als Flatpak), sonst im Standardbrowser. */
export function openWindow(url: string): void {
  const candidates: string[] = [];
  if (process.platform === 'win32') {
    const pf = [process.env['ProgramFiles(x86)'], process.env.ProgramFiles, process.env.LOCALAPPDATA].filter(Boolean) as string[];
    for (const p of pf) {
      candidates.push(join(p, 'Microsoft', 'Edge', 'Application', 'msedge.exe'));
      candidates.push(join(p, 'Google', 'Chrome', 'Application', 'chrome.exe'));
      candidates.push(join(p, 'Chromium', 'Application', 'chrome.exe'));
      candidates.push(join(p, 'BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe'));
    }
  }
  const defaultProfile = join(dataDir(), 'fenster');
  const found: WindowBrowser | null = process.platform === 'win32'
    ? (() => { const exe = candidates.find((c) => existsSync(c)); return exe ? { exe, profile: defaultProfile } : null; })()
    : findUnixBrowser({
      pathDirs: (process.env.PATH ?? '').split(':'), home: process.env.HOME || undefined, dataHome: process.env.XDG_DATA_HOME || undefined,
      defaultProfile, isFile: (p) => { try { return statSync(p).isFile(); } catch { return false; } },
    });
  try {
    if (found) {
      mkdirSync(found.profile, { recursive: true });
      tidyWindowProfile(found.profile);
      spawn(found.exe, windowArgs(`${url.replace(/\/?$/, '/')}?app=1`, found.profile), { detached: true, stdio: 'ignore' }).unref();
    } else if (process.platform === 'win32') {
      spawn('cmd.exe', ['/c', 'start', '', url], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
    } else {
      spawn(process.platform === 'darwin' ? 'open' : 'xdg-open', [url], { detached: true, stdio: 'ignore' }).unref();
    }
  } catch {
    console.log(`Bitte im Browser öffnen: ${url}`);
  }
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  if (argv.includes('--version') || argv.includes('-V')) { console.log(VERSION); return; }
  if (argv.includes('--help') || argv.includes('-h')) {
    console.log(`NeoBinz ${VERSION}\n\nneobinz [datei.nzb ...] [--no-window] [--register] [--mcp]\n`);
    return;
  }
  const noWindow = argv.includes('--no-window') || argv.includes('--headless');
  const opt = (name: string): string | null => {
    const i = argv.indexOf(name);
    return i >= 0 && argv[i + 1] ? argv.splice(i, 2)[1] : null;
  };
  const dataOpt = opt('--data');
  const portOpt = opt('--port');
  if (dataOpt) process.env.NEOBINZ_HOME = resolve(dataOpt);
  if (argv.includes('--mcp')) {
    // KI-Schnittstelle: spricht mit der laufenden Instanz, startet sie bei Bedarf ohne Fenster
    // config.json nicht selbst anlegen – sonst entfiele beim ersten echten Start der Alt.Binz-Import
    let c = !isFirstRun() ? await loadConfig() : defaultConfig();
    if (portOpt && Number(portOpt) > 0 && Number(portOpt) < 65536) c = { ...c, ui: { ...c.ui, port: Number(portOpt) } };
    const l = launcher();
    const extra = [...(dataOpt ? ['--data', resolve(dataOpt)] : []), ...(portOpt ? ['--port', portOpt] : [])];
    await runMcpServer({ base: baseUrl(c), version: VERSION, startApp: () => spawnDetached(l.command, [...l.args, '--no-window', ...extra]) });
    return;
  }
  const files = argv.filter((a) => !a.startsWith('--')).map((a) => resolve(a)).filter((a) => /\.nzb$/i.test(a) && existsSync(a));

  const firstRun = isFirstRun();
  let cfg = await loadConfig();
  let importSummary: string[] = [];
  if (firstRun && process.platform === 'win32') {
    // Erster Start: vorhandene Alt.Binz-Einstellungen übernehmen (ohne Passwörter)
    const r = await importAltBinz(cfg).catch(() => null);
    if (r?.found) { cfg = r.config; importSummary = r.summary; await saveConfig(cfg); }
  }
  if (portOpt && Number(portOpt) > 0 && Number(portOpt) < 65536) cfg = { ...cfg, ui: { ...cfg.ui, port: Number(portOpt) } };

  if (argv.includes('--register')) {
    console.log(await registerNzbHandler(launcher()));
    return;
  }

  // Einzelinstanz: läuft schon eine? Dann nur Dateien übergeben / Fenster zeigen.
  if (await ping(cfg)) {
    await handOver(cfg, files, noWindow);
    return;
  }
  // Sperrdatei: verhindert, dass zwei Instanzen gleichzeitig dieselbe Warteschlange laden
  if (!(await acquireLock(cfg))) {
    await handOver(cfg, files, noWindow);
    return;
  }
  if (!(await portFree(cfg)) && (await ping(cfg))) {
    await handOver(cfg, files, noWindow);
    return;
  }

  const engine = new Engine(cfg);
  await engine.start();
  for (const l of importSummary) engine.log('info', `Alt.Binz-Import: ${l}`);
  // Mitgelieferten NZB-Monkey (Installer) immer auf aktuellen Port/API-Key halten
  const syncMonkey = async (c: Config) => {
    const host = c.ui.host === '0.0.0.0' || c.ui.host === '::' ? '127.0.0.1' : c.ui.host;
    const r = await ensureBundledNzbMonkey(join(ROOT, '..'), { host, port: c.ui.port, apiKey: c.ui.apiKey }).catch((e) => { engine.log('warn', `NZB-Monkey-Einrichtung: ${e?.message ?? e}`); return 'missing'; });
    if (r === 'updated') engine.log('info', 'NZB-Monkey (mitgeliefert) sendet NZBs jetzt direkt an NeoBinz');
  };
  await syncMonkey(cfg);
  let stopping = false;
  const server = await startHttpServer({
    engine,
    getConfig: () => cfg,
    setConfig: async (c) => {
      cfg = c;
      await saveConfig(c);
      await engine.applyConfig(c);
      await syncMonkey(c);
    },
    launcher: launcher(),
    shutdown: () => { void shutdown(); },
  }).catch(async (e: any) => {
    if (e?.code === 'EADDRINUSE' && (await ping(cfg))) {
      // Zwei Starts gleichzeitig: die andere Instanz hat gewonnen – Dateien übergeben und still beenden
      await engine.stop().catch(() => {});
      await handOver(cfg, files, noWindow);
      process.exit(0);
    }
    return fatal(e?.code === 'EADDRINUSE'
    ? `Port ${cfg.ui.port} ist belegt (läuft ein anderes Programm darauf?). Bitte in ${join(dataDir(), 'config.json')} unter "ui" einen anderen "port" eintragen.`
    : `HTTP-Server konnte nicht starten: ${e?.message ?? e}`);
  });
  engine.on('config', () => saveConfig(cfg).catch(() => {}));
  // Protokoll zusätzlich in Datei (für Fehlersuche, max. ~5 MB mit einer Vorgängerdatei)
  const logFile = join(dataDir(), 'neobinz.log');
  let logSize = await fs.stat(logFile).then((s) => s.size).catch(() => 0);
  engine.on('log', (e: { time: number; level: string; msg: string }) => {
    const line = `${new Date(e.time).toISOString()} ${e.level.toUpperCase()} ${e.msg}\n`;
    logSize += line.length;
    if (logSize > 5 * 1024 * 1024) { logSize = 0; fs.rename(logFile, logFile + '.1').catch(() => {}); }
    fs.appendFile(logFile, line).catch(() => {});
  });

  const url = baseUrl(cfg);
  console.log(`NeoBinz ${VERSION} läuft: ${url}`);
  for (const f of files) {
    try { await engine.addNzb(await fs.readFile(f, 'utf8'), basename(f)); } catch (e: any) { console.error(`${f}: ${e?.message ?? e}`); }
  }
  if (!noWindow && cfg.ui.openWindow) openWindow(url);

  async function shutdown(): Promise<void> {
    if (stopping) return;
    stopping = true;
    console.log('NeoBinz wird beendet …');
    server.close();
    await engine.stop().catch(() => {});
    process.exit(0);
  }
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch((e) => fatal(String(e?.stack ?? e)));
