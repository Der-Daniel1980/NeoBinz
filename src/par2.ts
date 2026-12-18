// PAR2-Parser und Deobfuskierung (Umbenennen verschleierter Dateinamen anhand der par2-Metadaten).
import { createHash, randomBytes } from 'node:crypto';
import { closeSync, openSync, readSync, fstatSync } from 'node:fs';
import { lstat, open, readdir, rename } from 'node:fs/promises';
import { join } from 'node:path';
import { sanitizeFilename } from './util.ts';

export interface Par2FileEntry { fileId: string; name: string; size: number; md5: string; md5_16k: string }
export interface Par2Info { setId: string; files: Par2FileEntry[]; recoveryBlocks: number; isPar2: boolean }

const MAGIC = Buffer.from('PAR2\0PKT', 'latin1');
const HEADER = 64;
const MAX_BODY = 4 * 1024 * 1024; // FileDesc/Main-Pakete sind klein; alles darüber ist Müll
const TYPE_FILEDESC = 'PAR 2.0\0FileDesc';
const TYPE_MAIN = 'PAR 2.0\0Main\0\0\0\0';
const TYPE_RECV = 'PAR 2.0\0RecvSlic';

interface Reader { size: number; read(off: number, len: number): Buffer }

interface ScanResult extends Par2Info { firstExponent: number | null }

function bufferReader(buf: Buffer): Reader {
  return { size: buf.length, read: (off, len) => buf.subarray(off, Math.min(buf.length, off + len)) };
}

function fdReader(fd: number, size: number): Reader {
  return {
    size,
    read(off, len) {
      const n = Math.max(0, Math.min(len, size - off));
      const b = Buffer.alloc(n);
      let got = 0;
      while (got < n) {
        const r = readSync(fd, b, got, n - got, off + got);
        if (r <= 0) break;
        got += r;
      }
      return got === n ? b : b.subarray(0, got);
    },
  };
}

function findMagic(r: Reader, from: number): number {
  const CHUNK = 64 * 1024;
  let pos = from;
  while (pos + MAGIC.length <= r.size) {
    const chunk = r.read(pos, CHUNK + MAGIC.length - 1);
    const idx = chunk.indexOf(MAGIC);
    if (idx >= 0) return pos + idx;
    if (chunk.length < CHUNK) return -1;
    pos += CHUNK;
  }
  return -1;
}

function decodeName(b: Buffer): string {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(b);
  } catch {
    return b.toString('latin1');
  }
}

function scan(r: Reader): ScanResult {
  const info: ScanResult = { setId: '', files: [], recoveryBlocks: 0, isPar2: false, firstExponent: null };
  const seen = new Set<string>();
  let pos = findMagic(r, 0);
  while (pos >= 0 && pos + HEADER <= r.size) {
    const hdr = r.read(pos, HEADER);
    if (hdr.length < HEADER || !hdr.subarray(0, 8).equals(MAGIC)) { pos = findMagic(r, pos + 1); continue; }
    const lenBig = hdr.readBigUInt64LE(8);
    const len = lenBig > BigInt(Number.MAX_SAFE_INTEGER) ? -1 : Number(lenBig);
    if (len < HEADER || len % 4 !== 0 || pos + len > r.size) { pos = findMagic(r, pos + 1); continue; }
    const type = hdr.subarray(48, 64).toString('latin1');
    const setId = hdr.subarray(32, 48).toString('hex');

    if (type === TYPE_RECV) {
      if (len < HEADER + 4) { pos = findMagic(r, pos + 1); continue; }
      if (!info.setId) info.setId = setId;
      info.isPar2 = true;
      info.recoveryBlocks++;
      if (info.firstExponent === null) info.firstExponent = r.read(pos + HEADER, 4).readUInt32LE(0);
      pos = findMagic(r, pos + len);
      continue;
    }

    const small = type === TYPE_FILEDESC || type === TYPE_MAIN || len - HEADER <= 64 * 1024;
    if (!small || len - HEADER > MAX_BODY) {
      // Unbekannter/großer Pakettyp: nur überspringen, nicht prüfen
      if (!info.setId) info.setId = setId;
      info.isPar2 = true;
      pos = findMagic(r, pos + len);
      continue;
    }
    const body = r.read(pos + HEADER, len - HEADER);
    const md5 = createHash('md5').update(hdr.subarray(32, 64)).update(body).digest();
    if (body.length !== len - HEADER || !md5.equals(hdr.subarray(16, 32))) {
      pos = findMagic(r, pos + 1); // kaputtes Paket → nächstes Magic suchen
      continue;
    }
    if (!info.setId) info.setId = setId;
    info.isPar2 = true;
    if (type === TYPE_FILEDESC && body.length >= 56) {
      const fileId = body.subarray(0, 16).toString('hex');
      if (!seen.has(fileId)) {
        seen.add(fileId);
        let end = body.length;
        while (end > 56 && body[end - 1] === 0) end--;
        info.files.push({
          fileId,
          md5: body.subarray(16, 32).toString('hex'),
          md5_16k: body.subarray(32, 48).toString('hex'),
          size: Number(body.readBigUInt64LE(48)),
          name: decodeName(body.subarray(56, end)),
        });
      }
    }
    pos = findMagic(r, pos + len);
  }
  return info;
}

/** Parst einen kompletten par2-Puffer. Tolerant: kaputte Pakete werden übersprungen. */
export function parsePar2(buf: Buffer): Par2Info {
  const { firstExponent: _ignored, ...info } = scan(bufferReader(buf));
  return info;
}

/** Wie parsePar2, liest aber nur Paket-Header/FileDesc von der Platte (große Volumes bleiben ungelesen). */
export function parsePar2File(path: string): Par2Info & { firstExponent: number | null } {
  const fd = openSync(path, 'r');
  try {
    return scan(fdReader(fd, fstatSync(fd).size));
  } finally {
    closeSync(fd);
  }
}

export async function isPar2File(path: string): Promise<boolean> {
  let fh;
  try {
    fh = await open(path, 'r');
    const b = Buffer.alloc(8);
    const { bytesRead } = await fh.read(b, 0, 8, 0);
    return bytesRead === 8 && b.equals(MAGIC);
  } catch {
    return false;
  } finally {
    await fh?.close();
  }
}

/** MD5 der ersten 16 KiB (bei kleineren Dateien der ganzen Datei). */
export async function md5First16k(path: string): Promise<{ md5: string; size: number }> {
  const fh = await open(path, 'r');
  try {
    const b = Buffer.alloc(16384);
    const { bytesRead } = await fh.read(b, 0, 16384, 0);
    const st = await fh.stat();
    return { md5: createHash('md5').update(b.subarray(0, bytesRead)).digest('hex'), size: st.size };
  } finally {
    await fh.close();
  }
}

async function exists(p: string): Promise<boolean> {
  try { await lstat(p); return true; } catch { return false; }
}

/** Benennt um, ohne je eine andere Datei zu überschreiben. Reine Groß-/Kleinschreibungs-Änderungen laufen über einen Temp-Namen. */
export async function safeRename(dir: string, from: string, to: string): Promise<boolean> {
  if (from === to) return false;
  const a = join(dir, from);
  const b = join(dir, to);
  if (from.toLowerCase() === to.toLowerCase()) {
    try {
      const sb = await lstat(b, { bigint: true });
      const sa = await lstat(a, { bigint: true });
      if (sb.ino !== sa.ino || sb.dev !== sa.dev || sa.ino === 0n) return false; // andere Datei
    } catch { /* b existiert nicht → ok */ }
    const tmp = `${from}.neobinz-${randomBytes(4).toString('hex')}.tmp`;
    await rename(a, join(dir, tmp));
    await rename(join(dir, tmp), b);
    return true;
  }
  if (await exists(b)) return false;
  await rename(a, b);
  return true;
}

/** Basisname einer Release aus einem Dateinamen: ohne .001/.partNN/Endung. */
export function releaseBase(name: string): string {
  let s = name.replace(/\.\d{3}$/, '');
  s = s.replace(/\.[A-Za-z0-9]{1,5}$/, '');
  s = s.replace(/\.part\d+$/i, '');
  return s || name;
}

function commonPrefix(names: string[]): string {
  if (names.length === 0) return '';
  let p = names[0];
  for (const n of names) while (!n.startsWith(p)) p = p.slice(0, -1);
  return p.replace(/[ ._-]+$/, '');
}

function looksObfuscatedStem(stem: string): boolean {
  return /^[0-9a-f]{12,}$/i.test(stem) || (/^[A-Za-z0-9_-]{20,}$/.test(stem));
}

const pad2 = (n: number) => String(n).padStart(2, '0');

export async function deobfuscate(dir: string, log: (m: string) => void): Promise<Array<{ from: string; to: string }>> {
  const renames: Array<{ from: string; to: string }> = [];
  const dirents = await readdir(dir, { withFileTypes: true });
  const names = dirents.filter((d) => d.isFile()).map((d) => d.name);

  const par2Files: Array<{ name: string; info: Par2Info & { firstExponent: number | null } }> = [];
  const dataFiles: string[] = [];
  for (const n of names) {
    if (await isPar2File(join(dir, n))) {
      try { par2Files.push({ name: n, info: parsePar2File(join(dir, n)) }); } catch (e) { log(`par2 nicht lesbar: ${n}`); }
    } else dataFiles.push(n);
  }
  if (par2Files.length === 0) return renames;

  // Alle Einträge sammeln, nach md5_16k indizieren
  const byHash = new Map<string, Par2FileEntry[]>();
  const known = new Set<string>();
  for (const p of par2Files) {
    for (const e of p.info.files) {
      if (known.has(e.fileId)) continue;
      known.add(e.fileId);
      const l = byHash.get(e.md5_16k) ?? [];
      l.push(e);
      byHash.set(e.md5_16k, l);
    }
  }

  const used = new Set<string>();
  const hashed: Array<{ name: string; md5: string; size: number }> = [];
  for (const n of dataFiles) {
    try {
      const h = await md5First16k(join(dir, n));
      if (h.size > 0 && byHash.has(h.md5)) hashed.push({ name: n, ...h });
    } catch { /* gesperrt/verschwunden → ignorieren */ }
  }
  // Schon korrekt benannte Dateien zuerst reservieren
  for (const h of hashed) {
    const e = byHash.get(h.md5)!.find((x) => !used.has(x.fileId) && x.size === h.size && sanitizeFilename(x.name) === h.name);
    if (e) used.add(e.fileId);
  }
  for (const h of hashed) {
    const entries = byHash.get(h.md5)!;
    if (entries.some((x) => used.has(x.fileId) && x.size === h.size && sanitizeFilename(x.name) === h.name)) continue;
    const e = entries.find((x) => !used.has(x.fileId) && x.size === h.size);
    if (!e) continue;
    used.add(e.fileId);
    const target = sanitizeFilename(e.name);
    if (target === h.name) continue;
    try {
      if (await safeRename(dir, h.name, target)) {
        renames.push({ from: h.name, to: target });
        log(`Umbenannt: ${h.name} → ${target}`);
        const idx = dataFiles.indexOf(h.name);
        if (idx >= 0) dataFiles[idx] = target;
      } else log(`Umbenennen übersprungen (Ziel existiert): ${h.name} → ${target}`);
    } catch (err) {
      log(`Umbenennen fehlgeschlagen: ${h.name} → ${target} (${(err as Error).message})`);
    }
  }

  // par2-Dateien selbst umbenennen
  const sets = new Map<string, typeof par2Files>();
  for (const p of par2Files) {
    const l = sets.get(p.info.setId) ?? [];
    l.push(p);
    sets.set(p.info.setId, l);
  }
  for (const group of sets.values()) {
    const entries = new Map<string, Par2FileEntry>();
    for (const p of group) for (const e of p.info.files) entries.set(e.fileId, e);
    const list = [...entries.values()];
    if (list.length === 0) continue;
    const largest = list.reduce((a, b) => (b.size > a.size ? b : a));
    let base = sanitizeFilename(releaseBase(largest.name));
    if (list.length > 1 && /^[0-9a-f]{12,}$/i.test(base)) base = sanitizeFilename(commonPrefix(list.map((e) => e.name)), base);
    const sorted = [...group].sort((a, b) => a.info.recoveryBlocks - b.info.recoveryBlocks);
    let indexTaken = false;
    for (const p of sorted) {
      const lower = p.name.toLowerCase();
      const m = /^(.*?)(\.vol\d+\+\d+)?\.par2$/i.exec(p.name);
      const stem = m ? m[1] : p.name;
      const obfuscated = !lower.endsWith('.par2') || (m !== null && looksObfuscatedStem(stem));
      let target: string;
      if (!indexTaken && p === sorted[0]) {
        target = `${base}.par2`;
        indexTaken = true;
      } else if (p.info.recoveryBlocks > 0) {
        target = `${base}.vol${pad2(p.info.firstExponent ?? 0)}+${pad2(p.info.recoveryBlocks)}.par2`;
      } else continue;
      if (!obfuscated) continue;
      target = sanitizeFilename(target);
      if (target === p.name) continue;
      try {
        if (await safeRename(dir, p.name, target)) {
          renames.push({ from: p.name, to: target });
          log(`par2 umbenannt: ${p.name} → ${target}`);
        }
      } catch (err) {
        log(`par2-Umbenennen fehlgeschlagen: ${p.name} (${(err as Error).message})`);
      }
    }
  }
  return renames;
}
