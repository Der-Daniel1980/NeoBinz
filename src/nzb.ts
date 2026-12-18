import type { NzbDocument, NzbFile, NzbSegment } from './types.ts';

// Tolerantes, handgeschriebenes XML-Scanning für NZB-Dateien (kein DOM in Node).
// Ein einziger globaler Regex tokenisiert Kommentare, CDATA, Prozessoranweisungen,
// DOCTYPE sowie Start-/End-Tags; Textinhalt wird nur für die Elemente gesammelt,
// die ihn brauchen (segment, group, meta).

const TOKEN_RE =
  /<!--[\s\S]*?-->|<!\[CDATA\[([\s\S]*?)\]\]>|<\?[\s\S]*?\?>|<!DOCTYPE(?:[^>[]|\[[\s\S]*?\])*>|<(\/?)([^\s/>]+)((?:"[^"]*"|'[^']*'|[^>"'])*)>/gi;
const ATTR_RE = /([^\s=/]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
const ENTITY_RE = /&(?:#[xX]([0-9a-fA-F]+)|#([0-9]+)|(amp|lt|gt|quot|apos));/g;

const NAMED: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

function decodeEntities(s: string): string {
  if (s.indexOf('&') < 0) return s;
  return s.replace(ENTITY_RE, (match, hex?: string, dec?: string, name?: string) => {
    if (name) return NAMED[name]!;
    const cp = hex ? parseInt(hex, 16) : parseInt(dec!, 10);
    if (!Number.isFinite(cp) || cp < 0 || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) return match;
    return String.fromCodePoint(cp);
  });
}

function parseAttrs(src: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  if (src.indexOf('=') < 0) return attrs;
  ATTR_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = ATTR_RE.exec(src)) !== null) {
    const key = m[1]!.slice(m[1]!.lastIndexOf(':') + 1).toLowerCase();
    attrs[key] = decodeEntities(m[2] ?? m[3] ?? '');
  }
  return attrs;
}

function cleanMessageId(raw: string): string {
  let id = raw.trim();
  if (id.startsWith('<')) id = id.slice(1);
  if (id.endsWith('>')) id = id.slice(0, -1);
  return id.trim();
}

function finishSegments(segs: NzbSegment[]): NzbSegment[] {
  let sorted = true;
  for (let i = 1; i < segs.length; i++) {
    if (segs[i]!.number <= segs[i - 1]!.number) { sorted = false; break; }
  }
  if (sorted) return segs;
  const copy = segs.slice().sort((a, b) => a.number - b.number); // stabil: erstes Vorkommen bleibt vorn
  const out: NzbSegment[] = [];
  for (const s of copy) {
    if (out.length && out[out.length - 1]!.number === s.number) continue; // Duplikat
    out.push(s);
  }
  return out;
}

export function parseNzb(xml: string): NzbDocument {
  if (typeof xml !== 'string') throw new Error('Ungültiges NZB: Eingabe ist kein Text');
  if (xml.charCodeAt(0) === 0xfeff) xml = xml.slice(1);
  if (xml.trim() === '') throw new Error('Ungültiges NZB: Datei ist leer');

  const meta: Record<string, string[]> = {};
  const files: NzbFile[] = [];
  let sawRoot = false;
  let cur: NzbFile | null = null;

  // Textsammlung
  let capturing: string | null = null;
  let textBuf = '';
  let capAttrs: Record<string, string> = {};
  let lastEnd = 0;
  let seq = 0;

  TOKEN_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = TOKEN_RE.exec(xml)) !== null) {
    if (capturing !== null && m.index > lastEnd) textBuf += decodeEntities(xml.slice(lastEnd, m.index));
    lastEnd = m.index + m[0].length;

    if (m[1] !== undefined) { // CDATA
      if (capturing !== null) textBuf += m[1];
      continue;
    }
    const rawName = m[3];
    if (rawName === undefined) continue; // Kommentar / PI / DOCTYPE
    const name = rawName.slice(rawName.lastIndexOf(':') + 1).toLowerCase();

    if (m[2] === '/') { // End-Tag
      if (capturing === name) {
        const text = textBuf;
        capturing = null;
        textBuf = '';
        if (name === 'segment') {
          const id = cleanMessageId(text);
          if (cur && id) {
            let number = parseInt(capAttrs.number ?? '', 10);
            seq++;
            if (!Number.isFinite(number)) number = seq;
            const bytes = parseInt(capAttrs.bytes ?? '', 10);
            cur.segments.push({ number, bytes: Number.isFinite(bytes) ? bytes : 0, messageId: id });
          }
        } else if (name === 'group') {
          const g = text.trim();
          if (cur && g) cur.groups.push(g);
        } else if (name === 'meta') {
          const key = (capAttrs.type ?? '').trim().toLowerCase();
          if (key && !cur) (meta[key] ??= []).push(text.trim());
        }
      } else if (name === 'file' && cur) {
        files.push(cur);
        cur = null;
      }
      continue;
    }

    // Start-Tag (evtl. selbstschließend)
    const attrSrc = m[4]!;
    const selfClosing = attrSrc.endsWith('/');
    if (name === 'nzb') {
      sawRoot = true;
    } else if (name === 'file') {
      const a = parseAttrs(attrSrc);
      const date = parseInt(a.date ?? '', 10);
      cur = { subject: a.subject ?? '', poster: a.poster ?? '', date: Number.isFinite(date) ? date : 0, groups: [], segments: [] };
      seq = 0;
      if (selfClosing) { files.push(cur); cur = null; }
    } else if ((name === 'segment' || name === 'group' || name === 'meta') && !selfClosing) {
      capturing = name;
      textBuf = '';
      capAttrs = name === 'group' ? {} : parseAttrs(attrSrc);
    }
  }

  if (!sawRoot) throw new Error('Ungültiges NZB: Wurzelelement <nzb> fehlt – das ist keine NZB-Datei');
  if (cur) files.push(cur); // abgeschnittene Datei am Ende tolerieren

  const result: NzbFile[] = [];
  for (const f of files) {
    f.segments = finishSegments(f.segments);
    if (f.segments.length > 0) result.push(f);
  }
  if (result.length === 0) throw new Error('Ungültiges NZB: keine Dateien mit Segmenten gefunden');
  return { meta, files: result };
}

function esc(s: string): string {
  return s
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '') // in XML 1.0 nicht erlaubt
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export function serializeNzb(doc: NzbDocument): string {
  const out: string[] = [];
  out.push('<?xml version="1.0" encoding="UTF-8"?>');
  out.push('<!DOCTYPE nzb PUBLIC "-//newzBin//DTD NZB 1.1//EN" "http://www.newzbin.com/DTD/nzb/nzb-1.1.dtd">');
  out.push('<nzb xmlns="http://www.newzbin.com/DTD/2003/nzb">');
  const keys = Object.keys(doc.meta ?? {});
  if (keys.length) {
    out.push(' <head>');
    for (const k of keys) for (const v of doc.meta[k]!) out.push(`  <meta type="${esc(k)}">${esc(v)}</meta>`);
    out.push(' </head>');
  }
  for (const f of doc.files) {
    out.push(` <file poster="${esc(f.poster)}" date="${Math.trunc(f.date)}" subject="${esc(f.subject)}">`);
    out.push('  <groups>');
    for (const g of f.groups) out.push(`   <group>${esc(g)}</group>`);
    out.push('  </groups>');
    out.push('  <segments>');
    for (const s of f.segments) out.push(`   <segment bytes="${Math.trunc(s.bytes)}" number="${s.number}">${esc(s.messageId)}</segment>`);
    out.push('  </segments>');
    out.push(' </file>');
  }
  out.push('</nzb>');
  return out.join('\n') + '\n';
}

export function filenameFromSubject(subject: string): string | null {
  if (!subject) return null;
  const q = /"([^"]+)"/.exec(subject);
  if (q) {
    const n = q[1]!.trim();
    if (n) return n;
  }
  const y = /(?:^|[\s\]\-])([^\s"\\/]+\.[A-Za-z0-9]{1,8})\s+(?:-\s*)?(?:\[\d+\/\d+\]\s*)?yEnc\b/i.exec(subject);
  if (y) return y[1]!;
  return null;
}
