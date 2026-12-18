import { crc32 } from 'node:zlib';
import type { YencPart } from './types.ts';

export class YencError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'YencError';
  }
}

function field(line: string, key: string): string | null {
  const m = new RegExp(`(?:^|\\s)${key}=(\\S*)`).exec(line);
  return m ? m[1]! : null;
}

function intField(line: string, key: string): number | null {
  const v = field(line, key);
  if (v === null || v === '') return null;
  const n = parseInt(v, 10);
  return Number.isFinite(n) ? n : null;
}

function hexField(line: string, key: string): number | null {
  const v = field(line, key);
  if (v === null || v === '') return null;
  const n = parseInt(v, 16);
  return Number.isFinite(n) ? n >>> 0 : null;
}

/** Liest die Zeile ab `start` (ohne CR/LF). Liefert Ende-Index (Position des LF oder Pufferende). */
function lineEnd(buf: Buffer, start: number): number {
  const nl = buf.indexOf(10, start);
  return nl < 0 ? buf.length : nl;
}

/**
 * Dekodiert einen yEnc-Artikelrumpf (ohne Dot-Stuffing, mit CRLF). Reine Funktion –
 * läuft auch in worker_threads.
 */
export function decodeYenc(body: Buffer): YencPart {
  const len = body.length;

  // ---- =ybegin finden (am Zeilenanfang; Müll davor ignorieren) ----
  let pos = 0;
  let beginAt = -1;
  for (;;) {
    const idx = body.indexOf('=ybegin ', pos, 'latin1');
    if (idx < 0) break;
    if (idx === 0 || body[idx - 1] === 10) { beginAt = idx; break; }
    pos = idx + 1;
  }
  if (beginAt < 0) throw new YencError('Kein yEnc-Header (=ybegin) im Artikel gefunden');

  let le = lineEnd(body, beginAt);
  let lineStr = body.toString('latin1', beginAt, le);
  const nameIdx = lineStr.indexOf(' name=');
  let name = '';
  let head = lineStr;
  if (nameIdx >= 0) {
    name = body.toString('utf8', beginAt + nameIdx + 6, le).replace(/[\r\n]+$/, '').trimEnd();
    head = lineStr.slice(0, nameIdx);
  }
  const fileSize = intField(head, 'size') ?? 0;
  const part = intField(head, 'part');
  const total = intField(head, 'total');

  let i = Math.min(le + 1, len);
  let begin = 1;
  let end = fileSize;

  // ---- optional =ypart ----
  if (i + 7 <= len && body[i] === 61 && body.toString('latin1', i, i + 7) === '=ypart ') {
    le = lineEnd(body, i);
    lineStr = body.toString('latin1', i, le);
    begin = intField(lineStr, 'begin') ?? 1;
    end = intField(lineStr, 'end') ?? fileSize;
    i = Math.min(le + 1, len);
  }

  // ---- Daten dekodieren (ein Durchlauf, vorallozierter Ausgabepuffer) ----
  const out = Buffer.allocUnsafe(Math.max(0, len - i));
  let o = 0;
  let yendLine: string | null = null;

  for (;;) {
    // Am Zeilenanfang: Steuerzeile?
    if (i < len && body[i] === 61 && body[i + 1] === 121) { // "=y"
      le = lineEnd(body, i);
      lineStr = body.toString('latin1', i, le);
      if (lineStr.startsWith('=yend')) { yendLine = lineStr; break; }
      i = Math.min(le + 1, len); // unbekannte/doppelte Steuerzeile überspringen
      continue;
    }
    // Zeile dekodieren
    let hitLf = false;
    while (i < len) {
      let b = body[i++]!;
      if (b === 61) { // Escape
        if (i >= len) break;
        b = body[i++]!;
        out[o++] = (b - 106) & 255; // -64 -42
      } else if (b === 10) {
        hitLf = true;
        break;
      } else if (b !== 13) {
        out[o++] = (b - 42) & 255;
      }
    }
    if (!hitLf) break; // Pufferende
  }

  const data = out.subarray(0, o);
  const result: YencPart = {
    name,
    fileSize,
    part,
    total,
    begin,
    end,
    data,
    crcOk: false,
  };

  if (yendLine === null) return result; // fehlendes =yend → unvollständig

  // ---- =yend auswerten ----
  const size = intField(yendLine, 'size');
  const expected = part !== null
    ? hexField(yendLine, 'pcrc32')
    : (hexField(yendLine, 'crc32') ?? hexField(yendLine, 'pcrc32'));
  let ok: boolean | null = null;
  if (expected !== null) ok = (crc32(data) >>> 0) === expected;
  if (size !== null && size !== o) ok = false;
  result.crcOk = ok;
  return result;
}

function hex8(n: number): string {
  return (n >>> 0).toString(16).padStart(8, '0');
}

/** yEnc-Encoder (für Tests/Mockserver). Liefert den vollständigen Artikelrumpf mit CRLF. */
export function encodeYenc(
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
