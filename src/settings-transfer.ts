/**
 * Einstellungen exportieren und importieren – als Datei, wahlweise verschlüsselt.
 *
 * Dateiformat (Version 1, gleich in Node- und Rust-Ausgabe):
 *   { format: "neobinz-settings", version: 1, app, exportedAt, encrypted: false, content }
 *   { format: "neobinz-settings", version: 1, app, exportedAt, encrypted: true,
 *     kdf: { name: "pbkdf2-sha256", iterations, salt }, cipher: "aes-256-gcm", nonce, data }
 * `content` = { sections: [...], secrets: bool, settings: {...} }; verschlüsselt ist es JSON in `data`
 * (Base64 von Chiffrat + 16-Byte-Tag, zusätzlich authentifiziert mit "neobinz-settings/1").
 */
import { createCipheriv, createDecipheriv, pbkdf2, randomBytes } from 'node:crypto';
import { promisify } from 'node:util';
import { existsSync, statSync } from 'node:fs';
import { normalizeConfig } from './config.ts';
import type { Config } from './types.ts';
import { normalizeStats, type Stats } from './stats.ts';

export const SETTINGS_FORMAT = 'neobinz-settings';
export const SECTIONS = ['servers', 'indexers', 'folders', 'post', 'tools', 'ui', 'stats'] as const;
export type Section = (typeof SECTIONS)[number];
export const KDF_ITERATIONS = 600_000;
const AAD = Buffer.from('neobinz-settings/1');
export const MIN_PASSWORD = 8;
const pbkdf2Async = promisify(pbkdf2);

export class TransferError extends Error {
  status: number;
  constructor(status: number, message: string) { super(message); this.status = status; }
}

export interface ExportOptions { sections: string[]; secrets: boolean; password?: string; app: string; now?: Date; /** Download-Statistik für den Bereich „stats“ */ stats?: Stats }

export interface ImportPreview {
  encrypted: boolean;
  needPassword: boolean;
  app: string;
  exportedAt: string;
  sections: Section[];
  secrets: boolean;
  counts: { servers: number; indexers: number };
  warnings: string[];
}

function checkSections(list: unknown): Section[] {
  if (!Array.isArray(list)) throw new TransferError(400, 'Keine Bereiche angegeben');
  const out = SECTIONS.filter((s) => list.includes(s));
  if (!out.length) throw new TransferError(400, 'Bitte mindestens einen Bereich auswählen');
  return out;
}

/** Die gewählten Bereiche aus der Konfiguration (ohne Geheimnisse, wenn `secrets` aus ist). */
export function pickSettings(cfg: Config, sections: Section[], secrets: boolean, stats?: Stats): Record<string, unknown> {
  const s: Record<string, unknown> = {};
  if (sections.includes('servers')) s.servers = cfg.servers.map((x) => ({ ...x, password: secrets ? x.password : '' }));
  if (sections.includes('indexers')) s.indexers = cfg.indexers.map((x) => ({ ...x, apiKey: secrets ? x.apiKey : '' }));
  if (sections.includes('folders')) Object.assign(s, { downloadDir: cfg.downloadDir, completeDir: cfg.completeDir, watchDir: cfg.watchDir, minFreeSpaceMB: cfg.minFreeSpaceMB });
  if (sections.includes('post')) Object.assign(s, { post: { ...cfg.post }, speedLimitBps: cfg.speedLimitBps });
  if (sections.includes('tools')) s.tools = { ...cfg.tools };
  if (sections.includes('stats') && stats) s.stats = stats;
  if (sections.includes('ui')) s.ui = { language: cfg.ui.language, host: cfg.ui.host, port: cfg.ui.port, openWindow: cfg.ui.openWindow, apiKey: secrets ? cfg.ui.apiKey : '' };
  return s;
}

export async function exportSettings(cfg: Config, o: ExportOptions): Promise<Record<string, unknown>> {
  const sections = checkSections(o.sections);
  const content = { sections, secrets: !!o.secrets, settings: pickSettings(cfg, sections, !!o.secrets, o.stats) };
  const head = { format: SETTINGS_FORMAT, version: 1, app: o.app, exportedAt: (o.now ?? new Date()).toISOString() };
  const pw = o.password ?? '';
  if (!pw) return { ...head, encrypted: false, content };
  if ([...pw].length < MIN_PASSWORD) throw new TransferError(400, `Das Passwort muss mindestens ${MIN_PASSWORD} Zeichen haben`);
  const salt = randomBytes(16);
  const nonce = randomBytes(12);
  const key = await pbkdf2Async(Buffer.from(pw, 'utf8'), salt, KDF_ITERATIONS, 32, 'sha256');
  const c = createCipheriv('aes-256-gcm', key, nonce);
  c.setAAD(AAD);
  const data = Buffer.concat([c.update(Buffer.from(JSON.stringify(content), 'utf8')), c.final(), c.getAuthTag()]);
  return {
    ...head, encrypted: true,
    kdf: { name: 'pbkdf2-sha256', iterations: KDF_ITERATIONS, salt: salt.toString('base64') },
    cipher: 'aes-256-gcm', nonce: nonce.toString('base64'), data: data.toString('base64'),
  };
}

interface Opened { encrypted: boolean; needPassword: boolean; app: string; exportedAt: string; content?: { sections: Section[]; secrets: boolean; settings: any } }

function b64(v: unknown, what: string): Buffer {
  if (typeof v !== 'string' || !/^[A-Za-z0-9+/]*={0,2}$/.test(v)) throw new TransferError(400, `Datei beschädigt (${what})`);
  return Buffer.from(v, 'base64');
}

/** Datei prüfen und (falls nötig) entschlüsseln. Ohne Passwort bei verschlüsselter Datei: needPassword. */
export async function openSettingsFile(file: any, password?: string): Promise<Opened> {
  if (!file || typeof file !== 'object' || file.format !== SETTINGS_FORMAT) throw new TransferError(400, 'Das ist keine NeoBinz-Einstellungsdatei');
  if (file.version !== 1) throw new TransferError(400, `Unbekannte Version der Einstellungsdatei (${String(file.version)}) – bitte NeoBinz aktualisieren`);
  const meta = { app: String(file.app ?? ''), exportedAt: String(file.exportedAt ?? '') };
  let content: any;
  if (file.encrypted === true) {
    if (!password) return { encrypted: true, needPassword: true, ...meta };
    const k = file.kdf ?? {};
    const it = k.iterations;
    if (k.name !== 'pbkdf2-sha256' || file.cipher !== 'aes-256-gcm' || !Number.isInteger(it) || it < 10_000 || it > 10_000_000) {
      throw new TransferError(400, 'Unbekanntes Verschlüsselungsverfahren in der Datei');
    }
    const salt = b64(k.salt, 'salt');
    const nonce = b64(file.nonce, 'nonce');
    const data = b64(file.data, 'data');
    if (salt.length < 8 || nonce.length !== 12 || data.length < 17) throw new TransferError(400, 'Datei beschädigt');
    const key = await pbkdf2Async(Buffer.from(password, 'utf8'), salt, it, 32, 'sha256');
    try {
      const d = createDecipheriv('aes-256-gcm', key, nonce);
      d.setAAD(AAD);
      d.setAuthTag(data.subarray(data.length - 16));
      content = JSON.parse(Buffer.concat([d.update(data.subarray(0, data.length - 16)), d.final()]).toString('utf8'));
    } catch {
      throw new TransferError(400, 'Falsches Passwort oder beschädigte Datei');
    }
  } else if (file.encrypted === false) {
    content = file.content;
  } else {
    throw new TransferError(400, 'Datei beschädigt');
  }
  if (!content || typeof content !== 'object' || !content.settings || typeof content.settings !== 'object' || Array.isArray(content.settings)) {
    throw new TransferError(400, 'Datei beschädigt (Inhalt)');
  }
  const sections = Array.isArray(content.sections) ? SECTIONS.filter((s) => content.sections.includes(s)) : [];
  return { encrypted: file.encrypted === true, needPassword: false, ...meta, content: { sections, secrets: !!content.secrets, settings: content.settings } };
}

/** Hinweise zu Dingen, die beim Import Programme ausführen können. */
function warningsOf(settings: any, sections: Section[]): string[] {
  const w: string[] = [];
  const script = settings?.post?.script;
  if (sections.includes('post') && typeof script === 'string' && script.trim()) w.push(`Enthält ein Skript nach Abschluss: ${script.trim()}`);
  if (sections.includes('tools')) {
    for (const [k, v] of Object.entries(settings?.tools ?? {})) if (typeof v === 'string' && v.trim()) w.push(`Enthält einen Programmpfad (${k}): ${v.trim()}`);
  }
  const host = settings?.ui?.host;
  if (sections.includes('ui') && typeof host === 'string' && host.trim() && !['127.0.0.1', 'localhost', '::1'].includes(host.trim())) {
    w.push(`Macht die Oberfläche im Netzwerk erreichbar (Adresse ${host.trim()})`);
  }
  return w;
}

export async function previewImport(file: any, password?: string): Promise<ImportPreview> {
  const o = await openSettingsFile(file, password);
  if (o.needPassword || !o.content) {
    return { encrypted: o.encrypted, needPassword: true, app: o.app, exportedAt: o.exportedAt, sections: [], secrets: false, counts: { servers: 0, indexers: 0 }, warnings: [] };
  }
  const st = o.content.settings;
  return {
    encrypted: o.encrypted, needPassword: false, app: o.app, exportedAt: o.exportedAt,
    sections: o.content.sections, secrets: o.content.secrets,
    counts: { servers: Array.isArray(st.servers) ? st.servers.length : 0, indexers: Array.isArray(st.indexers) ? st.indexers.length : 0 },
    warnings: warningsOf(st, o.content.sections),
  };
}

function isDir(p: string): boolean { try { return statSync(p).isDirectory(); } catch { return false; } }

const FOLDER_LABEL: Record<string, string> = { downloadDir: 'Download-Ordner', completeDir: 'Fertig-Ordner', watchDir: 'Überwachungsordner' };

/** Gewählte Bereiche in die aktuelle Konfiguration übernehmen. Gibt die neue Konfiguration und Hinweise zurück. */
export async function applyImport(cur: Config, file: any, password: string | undefined, wanted: string[],
  fs: { isDir(p: string): boolean; isFile(p: string): boolean } = { isDir, isFile: (p) => existsSync(p) && !isDir(p) },
): Promise<{ config: Config; notes: string[]; applied: Section[]; stats: Stats | null }> {
  const o = await openSettingsFile(file, password);
  if (o.needPassword || !o.content) throw new TransferError(400, 'Die Datei ist verschlüsselt – bitte Passwort eingeben');
  const chosen = checkSections(wanted).filter((s) => o.content!.sections.includes(s));
  if (!chosen.length) throw new TransferError(400, 'Die gewählten Bereiche sind in der Datei nicht enthalten');
  const st = o.content.settings;
  const base: any = JSON.parse(JSON.stringify(cur));
  const notes: string[] = [];
  const str = (v: unknown) => (typeof v === 'string' ? v : '');

  if (chosen.includes('servers') && Array.isArray(st.servers)) {
    base.servers = st.servers.filter((x: any) => x && typeof x === 'object').map((x: any) => {
      const s = { ...x };
      if (!str(s.password)) {
        const m = cur.servers.find((c) => c.id === s.id) ?? cur.servers.find((c) => c.host === s.host && c.username === s.username);
        if (m) s.password = m.password;
      }
      return s;
    });
    const noPw = base.servers.filter((s: any) => s.enabled !== false && str(s.username) && !str(s.password)).length;
    notes.push(`${base.servers.length} Server übernommen` + (noPw ? ` – bei ${noPw} fehlt das Passwort, bitte eintragen` : ''));
  }
  if (chosen.includes('indexers') && Array.isArray(st.indexers)) {
    base.indexers = st.indexers.filter((x: any) => x && typeof x === 'object').map((x: any) => {
      const s = { ...x };
      if (!str(s.apiKey)) {
        const m = cur.indexers.find((c) => c.id === s.id) ?? cur.indexers.find((c) => c.url === s.url);
        if (m) s.apiKey = m.apiKey;
      }
      return s;
    });
    const noKey = base.indexers.filter((s: any) => s.enabled !== false && !str(s.apiKey)).length;
    notes.push(`${base.indexers.length} Indexer übernommen` + (noKey ? ` – bei ${noKey} fehlt der API-Schlüssel` : ''));
  }
  if (chosen.includes('folders')) {
    for (const k of ['downloadDir', 'completeDir', 'watchDir']) {
      const v = st[k];
      if (typeof v !== 'string') continue;
      if (v && !fs.isDir(v)) notes.push(`${FOLDER_LABEL[k]} „${v}“ gibt es hier nicht – bisheriger bleibt`);
      else base[k] = v;
    }
    if (typeof st.minFreeSpaceMB === 'number') base.minFreeSpaceMB = st.minFreeSpaceMB;
    notes.push('Ordner übernommen');
  }
  if (chosen.includes('post')) {
    if (st.post && typeof st.post === 'object') base.post = { ...base.post, ...st.post };
    if (typeof st.speedLimitBps === 'number') base.speedLimitBps = st.speedLimitBps;
    notes.push('Nachbearbeitung übernommen');
  }
  if (chosen.includes('tools') && st.tools && typeof st.tools === 'object') {
    for (const k of ['par2', 'sevenZip', 'unrar']) {
      const v = st.tools[k];
      if (typeof v !== 'string') continue;
      if (v && !fs.isFile(v)) { base.tools[k] = ''; notes.push(`Programm „${v}“ gibt es hier nicht – wird automatisch gesucht`); }
      else base.tools[k] = v;
    }
    notes.push('Werkzeuge übernommen');
  }
  if (chosen.includes('ui') && st.ui && typeof st.ui === 'object') {
    for (const k of ['language', 'host', 'port', 'openWindow']) if (st.ui[k] !== undefined) base.ui[k] = st.ui[k];
    if (str(st.ui.apiKey)) base.ui.apiKey = st.ui.apiKey;
    notes.push('Oberfläche übernommen' + (st.ui.port !== undefined && st.ui.port !== cur.ui.port ? ' – neuer Port gilt nach einem Neustart' : ''));
  }
  let stats: Stats | null = null;
  if (chosen.includes('stats')) {
    stats = normalizeStats(st.stats);
    if (stats) { const n = Object.keys(stats.months).length; notes.push(`Statistik übernommen (${n} ${n === 1 ? "Monat" : "Monate"})`); }
  }
  return { config: normalizeConfig(base, cur), notes, applied: chosen, stats };
}
