// Packt die PNG-Größen aus build/icon/ in rust/app/windows/neobinz.ico (PNG-komprimierte Einträge).
// Nur nötig, wenn sich das Symbol ändert: node build/make-ico.mjs
import { readFileSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const sizes = [16, 24, 32, 48, 64, 128, 256];
const pngs = sizes.map((n) => readFileSync(join(here, 'icon', `icon-${n}.png`)));
const header = Buffer.alloc(6);
header.writeUInt16LE(0, 0);
header.writeUInt16LE(1, 2); // Typ: Icon
header.writeUInt16LE(sizes.length, 4);
const dir = Buffer.alloc(16 * sizes.length);
let offset = 6 + dir.length;
sizes.forEach((n, i) => {
  const o = i * 16;
  dir.writeUInt8(n >= 256 ? 0 : n, o);
  dir.writeUInt8(n >= 256 ? 0 : n, o + 1);
  dir.writeUInt8(0, o + 2);
  dir.writeUInt8(0, o + 3);
  dir.writeUInt16LE(1, o + 4);  // Farbebenen
  dir.writeUInt16LE(32, o + 6); // Bit pro Pixel
  dir.writeUInt32LE(pngs[i].length, o + 8);
  dir.writeUInt32LE(offset, o + 12);
  offset += pngs[i].length;
});
const out = join(here, '..', 'rust', 'app', 'windows', 'neobinz.ico');
writeFileSync(out, Buffer.concat([header, dir, ...pngs]));
console.log(`ICO geschrieben: ${out}`);
