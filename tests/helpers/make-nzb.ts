import { randomBytes } from 'node:crypto';
import { encodeYenc } from '../../src/yenc.ts';
import { serializeNzb } from '../../src/nzb.ts';
import type { NzbDocument, NzbFile } from '../../src/types.ts';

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

  const doc: NzbDocument = { meta: {}, files: nzbFiles };
  return { nzbXml: serializeNzb(doc), articles };
}
