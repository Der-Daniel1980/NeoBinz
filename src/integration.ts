// Systemintegration: .nzb-Dateizuordnung (Windows-Registry / Linux-Desktop) und NZB-Monkey-Konfiguration.
import { spawn } from 'node:child_process';
import { copyFile, mkdir, readFile, readdir, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import { dirname, join } from 'node:path';

export interface Launcher { command: string; args: string[] }
export type RunFn = (cmd: string, args: string[]) => Promise<{ code: number | null; output: string }>;

export interface IntegrationEnv {
  platform?: NodeJS.Platform;
  home?: string;
  run?: RunFn; // Test-Einschleusung; Standard: echter Prozess
}

const PROG_ID = 'NeoBinz.nzb';

function defaultRun(cmd: string, args: string[]): Promise<{ code: number | null; output: string }> {
  return new Promise((resolve) => {
    let output = '';
    let child;
    try {
      child = spawn(cmd, args, { shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (e) {
      resolve({ code: null, output: (e as Error).message });
      return;
    }
    child.stdout.on('data', (d: Buffer) => { output += d.toString(); });
    child.stderr.on('data', (d: Buffer) => { output += d.toString(); });
    child.on('error', (e) => resolve({ code: null, output: e.message }));
    child.on('close', (code) => resolve({ code, output }));
  });
}

// ---------------------------------------------------------------- Windows

function winQuote(s: string): string {
  return /[\s"]/.test(s) || s === '' ? `"${s.replace(/"/g, '\\"')}"` : s;
}

export function buildWindowsCommandLine(l: Launcher): string {
  return [l.command, ...l.args].map(winQuote).join(' ') + ' "%1"';
}

/** Argumentlisten für reg.exe (pure Funktion, gut testbar). */
export function buildWindowsRegistryCommands(l: Launcher): string[][] {
  const base = 'HKCU\\Software\\Classes';
  return [
    ['add', `${base}\\.nzb`, '/ve', '/d', PROG_ID, '/f'],
    ['add', `${base}\\.nzb`, '/v', 'Content Type', '/d', 'application/x-nzb', '/f'],
    ['add', `${base}\\${PROG_ID}`, '/ve', '/d', 'NZB-Datei', '/f'],
    ['add', `${base}\\${PROG_ID}\\DefaultIcon`, '/ve', '/d', `${l.command},0`, '/f'],
    ['add', `${base}\\${PROG_ID}\\shell\\open\\command`, '/ve', '/d', buildWindowsCommandLine(l), '/f'],
  ];
}

// ---------------------------------------------------------------- Linux

function desktopQuote(s: string): string {
  // Desktop-Entry-Spezifikation: Argumente mit Sonderzeichen in "…", dort \ " ` $ mit Backslash, % verdoppeln
  const esc = s.replace(/%/g, '%%');
  if (!/[\s"'\\><~|&;$*?#()`]/.test(esc)) return esc;
  return `"${esc.replace(/([\\"`$])/g, '\\$1')}"`;
}

export function buildDesktopFile(l: Launcher): string {
  const exec = [l.command, ...l.args].map(desktopQuote).join(' ') + ' %f';
  return [
    '[Desktop Entry]',
    'Type=Application',
    'Name=NeoBinz',
    'GenericName=Usenet-Downloader',
    'Comment=NZB-Dateien herunterladen',
    `Exec=${exec}`,
    'Terminal=false',
    'MimeType=application/x-nzb;',
    'Categories=Network;FileTransfer;',
    'StartupNotify=false',
    '',
  ].join('\n');
}

export function buildMimeXml(): string {
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<mime-info xmlns="http://www.freedesktop.org/standards/shared-mime-info">',
    '  <mime-type type="application/x-nzb">',
    '    <comment>NZB file</comment>',
    '    <comment xml:lang="de">NZB-Datei</comment>',
    '    <glob pattern="*.nzb"/>',
    '  </mime-type>',
    '</mime-info>',
    '',
  ].join('\n');
}

// ---------------------------------------------------------------- Öffentliche API

export async function registerNzbHandler(launcher: Launcher, env: IntegrationEnv = {}): Promise<string> {
  const platform = env.platform ?? process.platform;
  const run = env.run ?? defaultRun;
  try {
    if (platform === 'win32') {
      for (const args of buildWindowsRegistryCommands(launcher)) {
        const r = await run('reg.exe', args);
        if (r.code !== 0) return `Registrierung fehlgeschlagen (reg.exe: ${r.output.trim().slice(0, 200) || 'Code ' + r.code}).`;
      }
      return 'NZB-Dateien werden jetzt mit NeoBinz geöffnet (Windows-Registrierung für den aktuellen Benutzer). Falls Windows weiterhin ein anderes Programm nutzt: Rechtsklick auf eine .nzb-Datei → „Öffnen mit“ → NeoBinz → „Immer“.';
    }
    if (platform === 'linux') {
      const home = env.home ?? os.homedir();
      const appsDir = join(home, '.local', 'share', 'applications');
      const mimeRoot = join(home, '.local', 'share', 'mime');
      await mkdir(appsDir, { recursive: true });
      await writeFile(join(appsDir, 'neobinz.desktop'), buildDesktopFile(launcher), { mode: 0o755 });
      await mkdir(join(mimeRoot, 'packages'), { recursive: true });
      await writeFile(join(mimeRoot, 'packages', 'neobinz-nzb.xml'), buildMimeXml());
      const notes: string[] = [];
      const upd = await run('update-mime-database', [mimeRoot]);
      if (upd.code !== 0) notes.push('update-mime-database nicht verfügbar');
      const udd = await run('update-desktop-database', [appsDir]);
      if (udd.code !== 0) notes.push('update-desktop-database nicht verfügbar');
      const xdg = await run('xdg-mime', ['default', 'neobinz.desktop', 'application/x-nzb']);
      if (xdg.code !== 0) {
        return `Desktop-Eintrag geschrieben (${join(appsDir, 'neobinz.desktop')}), aber xdg-mime fehlt oder schlug fehl. Installiere „xdg-utils“ und wiederhole den Vorgang, oder wähle NeoBinz beim Öffnen einer .nzb-Datei manuell.`;
      }
      return `NZB-Dateien werden jetzt mit NeoBinz geöffnet.${notes.length ? ' Hinweis: ' + notes.join(', ') + '.' : ''}`;
    }
    return `Automatische Dateizuordnung wird auf diesem System (${platform}) nicht unterstützt.`;
  } catch (e) {
    return `Dateizuordnung fehlgeschlagen: ${(e as Error).message}`;
  }
}

async function isFile(p: string): Promise<boolean> {
  try { return (await stat(p)).isFile(); } catch { return false; }
}

/** Sucht die NZB-Monkey-Konfiguration. Existiert nur das Programm ohne Konfiguration, wird der künftige Pfad geliefert. */
export async function findNzbMonkeyConfig(env: IntegrationEnv & { env?: NodeJS.ProcessEnv } = {}): Promise<string | null> {
  const platform = env.platform ?? process.platform;
  const run = env.run ?? defaultRun;
  const e = env.env ?? process.env;
  const home = env.home ?? os.homedir();
  if (platform !== 'win32') {
    const candidates = [
      join(e.XDG_CONFIG_HOME || join(home, '.config'), 'nzb-monkey-go.conf'),
      join(home, '.config', 'nzb-monkey-go.conf'),
    ];
    for (const c of candidates) if (await isFile(c)) return c;
    return null;
  }
  const dirs: string[] = [];
  if (e.LOCALAPPDATA) dirs.push(join(e.LOCALAPPDATA, 'Programs', 'nzb-monkey-go'));
  for (const pf of [e.ProgramFiles, e['ProgramFiles(x86)']]) if (pf) dirs.push(join(pf, 'nzb-monkey-go'));
  const userProfile = e.USERPROFILE || home;
  for (const base of [join(userProfile, 'Downloads'), join(userProfile, 'Desktop'), userProfile]) {
    try {
      for (const d of await readdir(base, { withFileTypes: true })) {
        if (d.isDirectory() && /^nzb-monkey-go/i.test(d.name)) dirs.push(join(base, d.name));
      }
    } catch { /* Ordner fehlt */ }
  }
  const w = await run('where', ['nzb-monkey-go']);
  if (w.code === 0) for (const line of w.output.split(/\r?\n/)) if (line.trim()) dirs.push(dirname(line.trim()));

  let exeDir: string | null = null;
  for (const d of dirs) {
    if (await isFile(join(d, 'config.txt'))) return join(d, 'config.txt');
    if (!exeDir && (await isFile(join(d, 'nzb-monkey-go.exe')))) exeDir = d;
  }
  return exeDir ? join(exeDir, 'config.txt') : null;
}

// ---------------------------------------------------------------- NZB-Monkey-Konfiguration (TOML-artig)

function parseValue(rest: string): { value: string; quoted: boolean; trailing: string } {
  const t = rest.trimStart();
  const lead = rest.slice(0, rest.length - t.length);
  if (t.startsWith('"')) {
    let i = 1;
    while (i < t.length && t[i] !== '"') i += t[i] === '\\' ? 2 : 1;
    return { value: t.slice(1, i), quoted: true, trailing: lead.length ? t.slice(i + 1) : t.slice(i + 1) };
  }
  const c = t.search(/\s+#/);
  if (c >= 0) return { value: t.slice(0, c), quoted: false, trailing: t.slice(c) };
  return { value: t.trimEnd(), quoted: false, trailing: t.slice(t.trimEnd().length) };
}

const esc = (s: string) => s.replace(/\\/g, '\\\\').replace(/"/g, '\\"');

interface Wanted { key: string; value: string; kind: 'string' | 'raw' }

/** Wendet die gewünschten Einstellungen auf den Konfigurationstext an; Kommentare und fremde Zeilen bleiben unverändert. */
export function applyNzbMonkeyConfig(text: string, opts: { host: string; port: number; apiKey: string }, defaultEol = '\n'): string {
  let bom = '';
  if (text.startsWith('\uFEFF')) { bom = '\uFEFF'; text = text.slice(1); }
  const eol = text.includes('\r\n') ? '\r\n' : text.includes('\n') ? '\n' : defaultEol;
  const lines = text === '' ? [] : text.split(/\r?\n/);
  if (lines.length && lines[lines.length - 1] === '') lines.pop();

  const host = opts.host === '0.0.0.0' || opts.host === '::' || opts.host === '' ? '127.0.0.1' : opts.host;
  const wanted: Array<{ section: string; items: Wanted[] }> = [
    { section: 'GENERAL', items: [{ key: 'target', value: 'SABNZBD', kind: 'string' }] },
    {
      section: 'SABNZBD', items: [
        { key: 'host', value: host, kind: 'string' },
        { key: 'port', value: String(opts.port), kind: 'raw' },
        { key: 'ssl', value: 'false', kind: 'raw' },
        { key: 'nzbkey', value: opts.apiKey, kind: 'string' },
        { key: 'basepath', value: '', kind: 'string' },
        { key: 'addpaused', value: 'false', kind: 'raw' },
      ],
    },
  ];

  const sectionRe = /^\s*\[([^\]]+)\]\s*(#.*)?$/;
  const keyRe = /^(\s*)([A-Za-z0-9_.-]+)(\s*=)(.*)$/;

  for (const w of wanted) {
    // Bereich suchen
    let start = -1;
    let end = lines.length;
    for (let i = 0; i < lines.length; i++) {
      const m = sectionRe.exec(lines[i]);
      if (!m) continue;
      if (start >= 0) { end = i; break; }
      if (m[1].trim().toUpperCase() === w.section) start = i;
    }
    if (start < 0) {
      if (lines.length && lines[lines.length - 1].trim() !== '') lines.push('');
      lines.push(`[${w.section}]`);
      for (const it of w.items) lines.push(`${it.key} = ${it.kind === 'string' ? `"${esc(it.value)}"` : it.value}`);
      continue;
    }
    const missing: Wanted[] = [];
    for (const it of w.items) {
      let found = false;
      for (let i = start + 1; i < end; i++) {
        const m = keyRe.exec(lines[i]);
        if (!m || m[2].toLowerCase() !== it.key) continue;
        const pv = parseValue(m[4]);
        const quote = it.kind === 'string' || pv.quoted;
        const sp = m[4].match(/^\s*/)![0] || ' ';
        lines[i] = `${m[1]}${m[2]}${m[3]}${sp}${quote ? `"${esc(it.value)}"` : it.value}${pv.trailing}`;
        found = true;
        break;
      }
      if (!found) missing.push(it);
    }
    if (missing.length) {
      let at = end;
      while (at > start + 1 && lines[at - 1].trim() === '') at--;
      lines.splice(at, 0, ...missing.map((it) => `${it.key} = ${it.kind === 'string' ? `"${esc(it.value)}"` : it.value}`));
    }
  }
  return bom + lines.join(eol) + eol;
}

export async function configureNzbMonkey(configPath: string, opts: { host: string; port: number; apiKey: string }): Promise<string> {
  try {
    let existing: string | null = null;
    try { existing = await readFile(configPath, 'utf8'); } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
    }
    const eol = process.platform === 'win32' ? '\r\n' : '\n';
    const next = applyNzbMonkeyConfig(existing ?? '', opts, eol);
    if (existing === null) {
      await mkdir(dirname(configPath), { recursive: true });
      await writeFile(configPath, next, 'utf8');
      return `NZB-Monkey-Konfiguration neu angelegt: ${configPath}`;
    }
    if (next === existing) return `NZB-Monkey ist bereits für NeoBinz konfiguriert (${configPath}).`;
    const bak = `${configPath}.bak`;
    let backupNote = '';
    if (await isFile(bak)) backupNote = ' (vorhandene .bak-Sicherung der Originaldatei bleibt erhalten)';
    else await copyFile(configPath, bak);
    await writeFile(configPath, next, 'utf8');
    return `NZB-Monkey konfiguriert: ${configPath} – Sicherung: ${bak}${backupNote}`;
  } catch (e) {
    return `NZB-Monkey-Konfiguration fehlgeschlagen: ${(e as Error).message}`;
  }
}

// ---------------------------------------------------------------- Mitgelieferter NZB-Monkey (Windows-Installer)

/** Pfade des mitgelieferten NZB-Monkey (<Programmordner>/nzbmonkey) oder null, wenn keiner dabei ist. */
export function bundledNzbMonkey(installRoot: string): { exe: string; config: string; template: string } | null {
  const dir = join(installRoot, 'nzbmonkey');
  const exe = join(dir, process.platform === 'win32' ? 'nzb-monkey-go.exe' : 'nzb-monkey-go');
  return { exe, config: join(dir, 'config.txt'), template: join(dir, 'config.default.txt') };
}

/**
 * Richtet den mitgelieferten NZB-Monkey so ein, dass er NZBs über die SABnzbd-kompatible API an NeoBinz schickt.
 * Legt config.txt aus der Vorlage an, falls sie fehlt; eigene Änderungen des Nutzers (Suchmaschinen usw.) bleiben erhalten.
 * Rückgabe: 'missing' (kein NZB-Monkey dabei), 'same' (schon richtig), 'updated'.
 */
export async function ensureBundledNzbMonkey(installRoot: string, opts: { host: string; port: number; apiKey: string }): Promise<'missing' | 'same' | 'updated'> {
  const b = bundledNzbMonkey(installRoot);
  if (!b || !(await isFile(b.exe))) return 'missing';
  let text: string;
  try { text = await readFile(b.config, 'utf8'); } catch {
    text = (await isFile(b.template)) ? await readFile(b.template, 'utf8') : '';
  }
  const eol = process.platform === 'win32' ? '\r\n' : '\n';
  const next = applyNzbMonkeyConfig(text, opts, eol);
  if (await isFile(b.config) && next === text) return 'same';
  await writeFile(b.config, next, 'utf8');
  return 'updated';
}
