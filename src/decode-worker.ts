import { parentPort } from 'node:worker_threads';
import { decodeYenc } from './yenc.ts';

parentPort!.on('message', (m: { id: number; body: Uint8Array }) => {
  try {
    const body = Buffer.from(m.body.buffer, m.body.byteOffset, m.body.byteLength);
    const part = decodeYenc(body);
    const data = part.data;
    const own = ownCopy(data);
    parentPort!.postMessage({ id: m.id, ok: true, part: { ...part, data: own } }, [own.buffer as ArrayBuffer]);
  } catch (e: any) {
    parentPort!.postMessage({ id: m.id, ok: false, error: String(e?.message ?? e) });
  }
});

/** Kopie mit eigenem ArrayBuffer (nie aus dem Buffer-Pool), damit transfer sicher ist. */
function ownCopy(b: Uint8Array): Uint8Array {
  if (b.byteOffset === 0 && b.byteLength === b.buffer.byteLength && b.byteLength >= 4096) return b;
  const u = new Uint8Array(new ArrayBuffer(b.byteLength));
  u.set(b);
  return u;
}
