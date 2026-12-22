import { randomBytes } from 'node:crypto';
import { crc32 } from 'node:zlib';

interface NzbSegment { number: number; bytes: number; messageId: string }
interface NzbFile { subject: string; poster: string; date: number; groups: string[]; segments: NzbSegment[] }

function hex8(n: number): string {
  return (n >>> 0).toString(16).padStart(8, '0');
}

/** yEnc-Encoder: vollständiger Artikelrumpf mit CRLF. */
function encodeYenc(
  data: Buffer,
  opts: { name: string; fileSize: number; part?: number; total?: number; begin?: number; lineLength?: number },
): Buffer {
  const lineLength = Math.max(8, opts.lineLength ?? 128);
  const len = data.length;
  const multi = opts.part !== undefined;
  const begin = opts.begin ?? 1;

  let header = `=ybegin ${multi ? `part=${opts.part} ` : ''}${opts.total !== undefined ? `total=${opts.total} ` : ''}line=${lineLength} size=${opts.fileSize} name=${opts.name}\r\n`;
  if (multi) header += `=ypart begin=${begin} end=${begin + len - 1}\r\n`;
  const crc = hex8(crc32(data));
  const trailer = multi
    ? `=yend size=${len} part=${opts.part} pcrc32=${crc}\r\n`
    : `=yend size=${len} crc32=${crc}\r\n`;

  const out = Buffer.allocUnsafe(len * 2 + Math.ceil(len / (lineLength - 1)) * 2 + 16);
  let o = 0;
  let col = 0;
  for (let i = 0; i < len; i++) {
    const c = (data[i]! + 42) & 255;
    const critical = c === 0 || c === 10 || c === 13 || c === 61
      || ((c === 9 || c === 32) && (col === 0 || col >= lineLength - 1 || i === len - 1))
      || (c === 46 && col === 0);
    if (critical) {
      out[o++] = 61;
      out[o++] = (c + 64) & 255;
      col += 2;
    } else {
      out[o++] = c;
      col++;
    }
    if (col >= lineLength) {
      out[o++] = 13;
      out[o++] = 10;
      col = 0;
    }
  }
  if (col > 0) {
    out[o++] = 13;
    out[o++] = 10;
  }
  return Buffer.concat([Buffer.from(header, 'utf8'), out.subarray(0, o), Buffer.from(trailer, 'latin1')]);
}

function esc(s: string): string {
  return s
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '') // in XML 1.0 nicht erlaubt
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function serializeNzb(files: NzbFile[]): string {
  const out: string[] = [];
  out.push('<?xml version="1.0" encoding="UTF-8"?>');
  out.push('<!DOCTYPE nzb PUBLIC "-//newzBin//DTD NZB 1.1//EN" "http://www.newzbin.com/DTD/nzb/nzb-1.1.dtd">');
  out.push('<nzb xmlns="http://www.newzbin.com/DTD/2003/nzb">');
  for (const f of files) {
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

export function makeTestRelease(
  files: Array<{ name: string; data: Buffer }>,
  opts: { segmentSize?: number; poster?: string; group?: string; obfuscate?: boolean } = {},
): { nzbXml: string; articles: Map<string, Buffer> } {
  const segmentSize = opts.segmentSize ?? 100_000;
  const poster = opts.poster ?? 'tester <tester@example.com>';
  const group = opts.group ?? 'alt.binaries.test';
  const articles = new Map<string, Buffer>();
  const nzbFiles: NzbFile[] = [];

  for (const f of files) {
    const wireName = opts.obfuscate ? randomBytes(16).toString('hex') : f.name;
    const total = Math.max(1, Math.ceil(f.data.length / segmentSize));
    const segments: NzbFile['segments'] = [];
    for (let i = 0; i < total; i++) {
      const begin = i * segmentSize;
      const slice = f.data.subarray(begin, Math.min(f.data.length, begin + segmentSize));
      const article = encodeYenc(slice, { name: wireName, fileSize: f.data.length, part: i + 1, total, begin: begin + 1 });
      const messageId = `${randomBytes(10).toString('hex')}@test.local`;
      articles.set(messageId, article);
      segments.push({ number: i + 1, bytes: article.length, messageId });
    }
    const subject = opts.obfuscate
      ? randomBytes(12).toString('hex')
      : `[test] - "${f.name}" yEnc (1/${total})`;
    nzbFiles.push({ subject, poster, date: 1700000000, groups: [group], segments });
  }

  return { nzbXml: serializeNzb(nzbFiles), articles };
}
