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
  if (s.length > 200) {
    const dot = s.lastIndexOf('.');
    const ext = dot > 0 && s.length - dot <= 12 ? s.slice(dot) : '';
    s = s.slice(0, 200 - ext.length) + ext;
  }
  return s;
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
