import { createServer } from 'node:net';

const handedOut = new Set<number>();

/**
 * Freier TCP-Port auf 127.0.0.1 aus dem Bereich [lo, hi] (Tests nutzen 7000–7099, nie 6790).
 * Innerhalb eines Prozesses wird jeder Port nur einmal vergeben; parallel laufende Testdateien
 * sollten getrennte Teilbereiche nutzen.
 */
export async function freePortIn(lo: number, hi: number): Promise<number> {
  for (let p = lo; p <= hi; p++) {
    if (handedOut.has(p)) continue;
    const free = await new Promise<boolean>((res) => {
      const s = createServer();
      s.once('error', () => res(false));
      s.listen(p, '127.0.0.1', () => s.close(() => res(true)));
    });
    if (free) { handedOut.add(p); return p; }
  }
  throw new Error(`Kein freier Port zwischen ${lo} und ${hi}`);
}
