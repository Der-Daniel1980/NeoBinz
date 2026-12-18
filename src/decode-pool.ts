// yEnc-Dekodierung auf mehreren CPU-Kernen (worker_threads).
// Alt.Binz hatte nur einen Decoder-Thread; hier dekodiert ein Pool parallel.
import { Worker } from 'node:worker_threads';
import { availableParallelism } from 'node:os';
import type { YencPart } from './types.ts';
import { decodeYenc } from './yenc.ts';

interface Pending {
  resolve: (p: YencPart) => void;
  reject: (e: Error) => void;
}

interface Slot {
  worker: Worker;
  busy: number;
  pending: Map<number, Pending>;
}

export class DecodePool {
  slots: Slot[] = [];
  seq = 0;
  disabled = false;
  size: number;

  constructor(size = Math.max(1, Math.min(availableParallelism() - 1, 8))) {
    this.size = size;
  }

  start(): void {
    try {
      for (let i = 0; i < this.size; i++) this.slots.push(this.spawn());
    } catch {
      this.disabled = true; // Fallback: im Hauptthread dekodieren
    }
  }

  spawn(): Slot {
    const worker = new Worker(new URL('./decode-worker.ts', import.meta.url));
    const slot: Slot = { worker, busy: 0, pending: new Map() };
    worker.on('message', (m: { id: number; ok: boolean; part?: any; error?: string }) => {
      const p = slot.pending.get(m.id);
      if (!p) return;
      slot.pending.delete(m.id);
      slot.busy--;
      if (m.ok) {
        const part = m.part;
        part.data = Buffer.from(part.data.buffer, part.data.byteOffset, part.data.byteLength);
        p.resolve(part as YencPart);
      } else {
        const e = new Error(m.error || 'yEnc-Fehler');
        e.name = 'YencError';
        p.reject(e);
      }
    });
    worker.on('error', (err) => {
      for (const p of slot.pending.values()) p.reject(err);
      slot.pending.clear();
      slot.busy = 0;
      const idx = this.slots.indexOf(slot);
      if (idx >= 0) {
        try { this.slots[idx] = this.spawn(); } catch { this.slots.splice(idx, 1); }
      }
    });
    worker.unref();
    return slot;
  }

  decode(body: Buffer): Promise<YencPart> {
    if (this.disabled || this.slots.length === 0) {
      try { return Promise.resolve(decodeYenc(body)); } catch (e) { return Promise.reject(e); }
    }
    let slot = this.slots[0];
    for (const s of this.slots) if (s.busy < slot.busy) slot = s;
    const idn = ++this.seq;
    // Eigenen ArrayBuffer übergeben (transferierbar, kein Pool-Buffer)
    const own = ownCopy(body);
    return new Promise((resolve, reject) => {
      slot.pending.set(idn, { resolve, reject });
      slot.busy++;
      slot.worker.postMessage({ id: idn, body: own }, [own.buffer as ArrayBuffer]);
    });
  }

  async stop(): Promise<void> {
    await Promise.all(this.slots.map((s) => s.worker.terminate()));
    this.slots = [];
  }
}

/** Kopie mit eigenem ArrayBuffer (nie aus dem Buffer-Pool), damit transfer sicher ist. */
function ownCopy(b: Uint8Array): Uint8Array {
  if (b.byteOffset === 0 && b.byteLength === b.buffer.byteLength && b.byteLength >= 4096) return b;
  const u = new Uint8Array(new ArrayBuffer(b.byteLength));
  u.set(b);
  return u;
}
