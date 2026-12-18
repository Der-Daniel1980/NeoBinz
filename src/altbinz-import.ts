// Übernahme von Einstellungen aus einer vorhandenen Alt.Binz-Installation (Windows).
// Liest %LOCALAPPDATA%\Alt.Binz\misc\config.abz (INI) und servers.abz (Binärliste).
// Passwörter werden bewusst NICHT übernommen (in Alt.Binz verschlüsselt gespeichert) –
// der Nutzer trägt sie in NeoBinz selbst ein.
import { promises as fs, existsSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import type { Config, ServerConfig } from './types.ts';
import { normalizeServer } from './config.ts';

export function altBinzDir(env: NodeJS.ProcessEnv = process.env): string {
  return join(env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local'), 'Alt.Binz', 'misc');
}

export function parseIni(text: string): Map<string, Map<string, string>> {
  const out = new Map<string, Map<string, string>>();
  let cur = new Map<string, string>();
  out.set('', cur);
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith(';')) continue;
    const sec = /^\[(.+)\]$/.exec(line);
    if (sec) {
      cur = out.get(sec[1]) ?? new Map();
      out.set(sec[1], cur);
      continue;
    }
    const i = line.indexOf('=');
    if (i > 0) cur.set(line.slice(0, i).trim(), line.slice(i + 1));
  }
  return out;
}

export interface AltBinzServer { name: string; host: string; port: number; connections: number; username: string }

/**
 * servers.abz: "Ver" + u8 Version + u32 Anzahl, danach je Server längenpräfixierte Strings
 * (u32 LE): Name, Host, Port, Verbindungen, [1 Byte], Benutzer, Passwort, [12 Byte].
 * Das Format ist nicht dokumentiert; der Parser sucht deshalb tolerant nach dieser Folge
 * und verwirft alles, was nicht plausibel ist. Das Passwortfeld wird übersprungen.
 */
export function parseServersAbz(buf: Buffer): AltBinzServer[] {
  const res: AltBinzServer[] = [];
  const str = (pos: number, max = 255): { s: string; next: number } | null => {
    if (pos + 4 > buf.length) return null;
    const len = buf.readUInt32LE(pos);
    if (len > max || pos + 4 + len > buf.length) return null;
    return { s: buf.toString('latin1', pos + 4, pos + 4 + len), next: pos + 4 + len };
  };
  for (let p = 0; p < buf.length - 8; p++) {
    const name = str(p, 100);
    if (!name || !name.s || !/^[\x20-\x7e\u00a0-\u00ff]+$/.test(name.s)) continue;
    const host = str(name.next, 255);
    if (!host || !/^[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/.test(host.s)) continue;
    const port = str(host.next, 5);
    if (!port || !/^\d{2,5}$/.test(port.s)) continue;
    const conns = str(port.next, 3);
    if (!conns || !/^\d{1,3}$/.test(conns.s)) continue;
    const user = str(conns.next + 1, 255);
    if (!user) continue;
    const pass = str(user.next, 1024);
    res.push({
      name: name.s.trim(),
      host: host.s.toLowerCase(),
      port: Number(port.s),
      connections: Number(conns.s),
      username: user.s.trim(),
    });
    p = (pass ? pass.next : user.next) - 1;
  }
  return res;
}

export interface ImportResult { config: Config; summary: string[]; found: boolean }

/** Übernimmt Alt.Binz-Einstellungen in eine Kopie von `base`. Vorhandene Server (gleicher Host) bleiben. */
export async function importAltBinz(base: Config, dir = altBinzDir()): Promise<ImportResult> {
  const cfgPath = join(dir, 'config.abz');
  const srvPath = join(dir, 'servers.abz');
  const summary: string[] = [];
  if (!existsSync(cfgPath) && !existsSync(srvPath)) return { config: base, summary: ['Keine Alt.Binz-Einstellungen gefunden.'], found: false };
  const c: Config = structuredClone(base);

  if (existsSync(cfgPath)) {
    const ini = parseIni(await fs.readFile(cfgPath, 'latin1'));
    const get = (sec: string, key: string) => ini.get(sec)?.get(key)?.trim() ?? '';
    const flag = (sec: string, key: string, def: boolean) => {
      const v = get(sec, key);
      return v === '' ? def : v === '1';
    };
    const dl = get('Basic', 'DownloadDir') || get('Main', 'DownloadDir') || findAny(ini, 'DownloadDir');
    const unrarTo = findAny(ini, 'UnrarDifferentDir');
    const unrarDifferent = findAny(ini, 'UnrarToDifferentDir') === '1';
    if (dl) { c.downloadDir = dl; summary.push(`Download-Ordner: ${dl}`); }
    const complete = unrarDifferent && unrarTo ? unrarTo : dl;
    if (complete) { c.completeDir = complete; summary.push(`Fertig-/Entpackordner: ${complete}`); }
    if (findAny(ini, 'MonitorFolderForNZBfiles') === '1') {
      const nzbDir = get('Basic', 'NZBDir') || findAny(ini, 'NZBDir');
      if (nzbDir) { c.watchDir = nzbDir; summary.push(`Überwachter NZB-Ordner: ${nzbDir}`); }
    }
    c.post.par2 = flag('PAR2', 'PAR2checking', true) || flag('PAR2', 'PAR2Repairing', true);
    c.post.extract = findAny(ini, 'AutoUnrar') !== '0';
    c.post.deleteArchives = findAny(ini, 'DeleteUnraredFiles') !== '0';
    c.post.deletePar2 = flag('PAR2', 'CleanupAfterPAR2Repairing', true);
    c.post.stripRootFolder = findAny(ini, 'RemoveLevel1Dir') === '1';
    const onDone = findAny(ini, 'OnFinishedDownload');
    if (onDone) c.post.script = onDone;
    summary.push(`Nachbearbeitung: par2 ${c.post.par2 ? 'an' : 'aus'}, Entpacken ${c.post.extract ? 'an' : 'aus'}, Archive löschen ${c.post.deleteArchives ? 'an' : 'aus'}, Wurzelordner entfernen ${c.post.stripRootFolder ? 'an' : 'aus'}`);
  }

  if (existsSync(srvPath)) {
    const servers = parseServersAbz(await fs.readFile(srvPath));
    for (const s of servers) {
      if (c.servers.some((x) => x.host.toLowerCase() === s.host)) {
        summary.push(`Server ${s.name} (${s.host}) ist schon eingetragen – übersprungen`);
        continue;
      }
      const ssl = s.port === 563 || s.port === 443 || s.port === 663;
      const srv: ServerConfig = normalizeServer({
        name: s.name, host: s.host, port: s.port, ssl, username: s.username, password: '',
        connections: Math.min(100, Math.max(1, s.connections || 10)), priority: 0, enabled: true,
      });
      c.servers.push(srv);
      summary.push(`Server übernommen: ${s.name} (${s.host}:${s.port}${ssl ? ', SSL' : ''}, ${srv.connections} Verbindungen) – Passwort bitte selbst eintragen`);
    }
  }
  return { config: c, summary, found: true };
}

function findAny(ini: Map<string, Map<string, string>>, key: string): string {
  for (const sec of ini.values()) {
    const v = sec.get(key);
    if (v !== undefined) return v.trim();
  }
  return '';
}
