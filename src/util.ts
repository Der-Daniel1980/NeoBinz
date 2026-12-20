import { randomBytes } from 'node:crypto';
import { isAbsolute, relative, resolve, sep } from 'node:path';

/** Liegt `child` in `parent` oder ist es derselbe Ordner? (Windows: Groß/Klein egal, „..“ aufgelöst) */
export function isWithin(child: string, parent: string): boolean {
  const norm = (p: string) => (process.platform === 'win32' ? resolve(p).toLowerCase() : resolve(p));
  const rel = relative(norm(parent), norm(child));
  return rel === '' || (rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel));
}

/** Liegt `child` echt unterhalb von `parent` (nicht derselbe Ordner)? */
export function isStrictlyInside(child: string, parent: string): boolean {
  return isWithin(child, parent) && !isWithin(parent, child);
}

const WIN_RESERVED = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\..*)?$/i;

/**
 * Macht aus einem nicht vertrauenswürdigen Namen (NZB, yEnc, par2, Archiv) einen
 * sicheren einzelnen Dateinamen: keine Pfadtrenner, kein "..", keine
 * Steuerzeichen, keine reservierten Windows-Namen, keine Punkte/Leerzeichen am Ende.
 */
export function sanitizeFilename(input: string, fallback = 'datei'): string {
  let s = String(input ?? '');
  // Nur den letzten Pfadbestandteil behalten
  s = s.split(/[\\/]/).filter(Boolean).pop() ?? '';
  // Steuerzeichen und unter Windows verbotene Zeichen ersetzen
  s = s.replace(/[\u0000-\u001f\u007f<>:"|?*]/g, '_');
  s = s.trim().replace(/[. ]+$/g, '');
  if (s === '' || s === '.' || s === '..') s = fallback;
  if (WIN_RESERVED.test(s)) s = '_' + s;
  // Höchstens 200 Zeichen (Codepoints – Surrogatpaare werden nie zerteilt), Endung bis 12 Zeichen bleibt
  const cps = [...s];
  if (cps.length > 200) {
    const dot = s.lastIndexOf('.');
    const ext = dot > 0 ? [...s.slice(dot)] : [];
    const keep = ext.length > 0 && ext.length <= 12 ? ext : [];
    let stem = cps.slice(0, 200 - keep.length).join('');
    if (!keep.length) stem = stem.replace(/[. ]+$/, ''); // Windows verwirft abschließende Punkte/Leerzeichen
    s = (stem + keep.join('')) || fallback;
  }
  // zusätzlich höchstens 240 Byte UTF-8 (Linux erlaubt 255 Byte je Name), Endung bis 16 Byte bleibt
  if (Buffer.byteLength(s, 'utf8') > MAX_NAME_BYTES) {
    const dot = s.lastIndexOf('.');
    const ext = dot > 0 ? s.slice(dot) : '';
    const keep = ext && Buffer.byteLength(ext, 'utf8') <= 16 ? ext : '';
    const stem = keep ? s.slice(0, dot) : s;
    let cut = truncateUtf8(stem, MAX_NAME_BYTES - Buffer.byteLength(keep, 'utf8'));
    if (!keep) cut = cut.replace(/[. ]+$/, '');
    s = (cut + keep) || fallback;
  }
  return s;
}

/** Höchstlänge eines Datei- bzw. Ordnernamens in Byte (UTF-8). */
export const MAX_NAME_BYTES = 240;

/** Kürzt auf höchstens `maxBytes` Byte UTF-8, nur an Zeichengrenzen (Codepoints, keine halben Surrogatpaare). */
export function truncateUtf8(s: string, maxBytes: number): string {
  if (Buffer.byteLength(s, 'utf8') <= maxBytes) return s;
  let out = '';
  let n = 0;
  for (const ch of s) {
    const b = Buffer.byteLength(ch, 'utf8');
    if (n + b > maxBytes) break;
    out += ch;
    n += b;
  }
  return out;
}

/**
 * Entfernt Geheimnisse aus Lognachrichten: `apikey=…`, `api_key=…`, `nzbkey=…`, `password=…`,
 * `pass=…`, `key=…`, `token=…` werden zu `…=********` (Groß-/Kleinschreibung egal).
 */
export function redactSecrets(msg: string): string {
  // Muster wie in Rust: Wortgrenze davor (also nicht „monkey=…“), Groß-/Kleinschreibung egal
  return msg.replace(/\b(apikey|api_key|nzbkey|password|pass|key|token)=([^&\s<>"']+)/gi, (_m, k: string) => `${k}=********`);
}

export function id(): string {
  return randomBytes(6).toString('hex');
}

export function formatBytes(n: number): string {
  if (!Number.isFinite(n) || n < 0) return '–';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  while (n >= 1024 && i < units.length - 1) { n /= 1024; i++; }
  return `${n.toFixed(i === 0 ? 0 : 1)} ${units[i]}`;
}

/** Einfacher Token-Bucket für die Bandbreitenbegrenzung (Bytes/Sekunde). */
export class TokenBucket {
  rate: number;
  tokens: number;
  last: number;
  constructor(rate: number) {
    this.rate = rate;
    this.tokens = rate;
    this.last = Date.now();
  }
  setRate(rate: number): void {
    this.rate = rate;
    this.tokens = Math.min(this.tokens, rate);
  }
  /** Wartet, bis n Bytes "verbraucht" werden dürfen. rate 0 = unbegrenzt. */
  async take(n: number): Promise<void> {
    for (;;) {
      if (this.rate <= 0) return;
      const now = Date.now();
      this.tokens = Math.min(this.rate, this.tokens + ((now - this.last) / 1000) * this.rate);
      this.last = now;
      if (this.tokens >= Math.min(n, this.rate)) {
        this.tokens -= n;
        return;
      }
      const need = Math.min(n, this.rate) - this.tokens;
      await sleep(Math.max(10, Math.ceil((need / this.rate) * 1000)));
    }
  }
}

export function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}
