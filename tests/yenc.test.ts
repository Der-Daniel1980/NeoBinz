import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { crc32 } from 'node:zlib';
import { decodeYenc, encodeYenc, YencError } from '../src/yenc.ts';

test('Round-trip für zufällige Binärdaten (Single-Part)', () => {
  for (const size of [0, 1, 2, 127, 128, 129, 1000, 65537]) {
    const data = randomBytes(size);
    const enc = encodeYenc(data, { name: 'test file.bin', fileSize: size });
    const dec = decodeYenc(enc);
    assert.ok(dec.data.equals(data), `size ${size}`);
    assert.equal(dec.name, 'test file.bin');
    assert.equal(dec.fileSize, size);
    assert.equal(dec.part, null);
    assert.equal(dec.begin, 1);
    assert.equal(dec.end, size);
    assert.equal(dec.crcOk, true);
  }
});

test('alle 256 Byte-Werte in allen Zeilenpositionen', () => {
  const all = Buffer.alloc(256 * 3);
  for (let i = 0; i < all.length; i++) all[i] = i & 255;
  for (const lineLength of [8, 9, 17, 64, 128, 256]) {
    const dec = decodeYenc(encodeYenc(all, { name: 'all.bin', fileSize: all.length, lineLength }));
    assert.ok(dec.data.equals(all), `lineLength ${lineLength}`);
    assert.equal(dec.crcOk, true);
  }
});

test('kritische Bytes: 0x00 0x0A 0x0D 0x3D, "." am Zeilenanfang, Tab/Space an Zeilenanfang und -ende', () => {
  // Originalwerte so wählen, dass das kodierte Byte (b+42) kritisch wird
  const enc = (c: number) => (c - 42) & 255;
  const data = Buffer.from([
    enc(0x00), enc(0x0a), enc(0x0d), enc(0x3d),
    enc(0x2e), enc(0x2e), // "." am Zeilenanfang (mit lineLength 8 oft an Position 0)
    enc(0x09), enc(0x20), enc(0x20), enc(0x09),
    ...Array.from({ length: 40 }, (_, i) => enc(i % 2 ? 0x20 : 0x09)),
    enc(0x20), // Space als allerletztes Zeichen
  ]);
  for (const lineLength of [8, 10, 16, 128]) {
    const encoded = encodeYenc(data, { name: 'k.bin', fileSize: data.length, lineLength });
    // Zeilen prüfen: kein Leerzeichen/Tab an Zeilenrändern der Datenzeilen, kein '.' am Anfang
    const lines = encoded.toString('latin1').split('\r\n').filter((l) => l && !l.startsWith('=y'));
    for (const l of lines) {
      assert.ok(!/^[.\t ]/.test(l), `Zeilenanfang kritisch: ${JSON.stringify(l)}`);
      assert.ok(!/[\t ]$/.test(l), `Zeilenende kritisch: ${JSON.stringify(l)}`);
      assert.ok(!l.includes('\0') && !l.includes('\n') && !l.includes('\r'));
    }
    const dec = decodeYenc(encoded);
    assert.ok(dec.data.equals(data), `lineLength ${lineLength}`);
    assert.equal(dec.crcOk, true);
  }
});

test('Multipart: begin/end/part/total und pcrc32', () => {
  const full = randomBytes(3000);
  const pieces = [full.subarray(0, 1000), full.subarray(1000, 2000), full.subarray(2000)];
  const out: Buffer[] = [];
  pieces.forEach((p, i) => {
    const art = encodeYenc(p, { name: 'multi.bin', fileSize: full.length, part: i + 1, total: 3, begin: i * 1000 + 1 });
    const dec = decodeYenc(art);
    assert.equal(dec.part, i + 1);
    assert.equal(dec.total, 3);
    assert.equal(dec.begin, i * 1000 + 1);
    assert.equal(dec.end, i * 1000 + p.length);
    assert.equal(dec.fileSize, 3000);
    assert.equal(dec.crcOk, true);
    out.push(dec.data);
  });
  assert.ok(Buffer.concat(out).equals(full));
});

test('Dateiname mit Leerzeichen, "=" und Unicode', () => {
  const name = 'Mein Film a=b (2024) – ü.part01.rar';
  const dec = decodeYenc(encodeYenc(Buffer.from('xyz'), { name, fileSize: 3 }));
  assert.equal(dec.name, name);
});

test('CRC-Fehler wird erkannt', () => {
  const data = randomBytes(500);
  const enc = encodeYenc(data, { name: 'c.bin', fileSize: 500, part: 1, total: 1 });
  // ein Datenbyte verfälschen (nicht in Steuerzeilen)
  const firstData = enc.indexOf('\n', enc.indexOf('=ypart')) + 1;
  const bad = Buffer.from(enc);
  let k = firstData + 3;
  // kein Escape-Zeichen treffen
  while (bad[k] === 61 || bad[k - 1] === 61) k++;
  bad[k] = bad[k] === 65 ? 66 : 65;
  assert.equal(decodeYenc(bad).crcOk, false);
  // verfälschte CRC im Trailer
  const str = enc.toString('latin1').replace(/pcrc32=[0-9a-f]{8}/, 'pcrc32=deadbeef');
  assert.equal(decodeYenc(Buffer.from(str, 'latin1')).crcOk, false);
});

test('Single-Part: crc32 wird geprüft; Größen-Mismatch → crcOk=false', () => {
  const data = randomBytes(300);
  const enc = encodeYenc(data, { name: 's.bin', fileSize: 300 });
  assert.match(enc.toString('latin1'), /crc32=[0-9a-f]{8}/);
  assert.equal(decodeYenc(enc).crcOk, true);
  const sizeBad = Buffer.from(enc.toString('latin1').replace(/=yend size=300/, '=yend size=299'), 'latin1');
  assert.equal(decodeYenc(sizeBad).crcOk, false);
});

test('keine CRC im =yend → crcOk=null', () => {
  const data = Buffer.from('hallo welt');
  const enc = encodeYenc(data, { name: 'n.bin', fileSize: data.length });
  const str = enc.toString('latin1').replace(/ crc32=[0-9a-f]{8}/, '');
  const dec = decodeYenc(Buffer.from(str, 'latin1'));
  assert.equal(dec.crcOk, null);
  assert.ok(dec.data.equals(data));
});

test('Müll vor =ybegin wird ignoriert', () => {
  const data = randomBytes(200);
  const enc = encodeYenc(data, { name: 'j.bin', fileSize: 200, part: 1, total: 1 });
  const junk = Buffer.from('Header: foo\r\nX-Foo: =ybegin trap\r\n\r\nSome text =ybegin not at line start\r\n', 'latin1');
  const dec = decodeYenc(Buffer.concat([junk, enc]));
  assert.ok(dec.data.equals(data));
  assert.equal(dec.name, 'j.bin');
  assert.equal(dec.crcOk, true);
});

test('fehlendes =yend → Daten zurück, crcOk=false', () => {
  const data = randomBytes(400);
  const enc = encodeYenc(data, { name: 't.bin', fileSize: 400, part: 1, total: 1 });
  const cut = enc.subarray(0, enc.indexOf('=yend'));
  const dec = decodeYenc(cut);
  assert.equal(dec.crcOk, false);
  assert.ok(dec.data.equals(data));
  // mitten in der Datenzeile abgeschnitten
  const cut2 = enc.subarray(0, enc.indexOf('=yend') - 50);
  const dec2 = decodeYenc(cut2);
  assert.equal(dec2.crcOk, false);
  assert.ok(dec2.data.length < 400 && dec2.data.length > 300);
});

test('kein =ybegin → YencError', () => {
  assert.throws(() => decodeYenc(Buffer.from('nur text\r\nohne header\r\n')), YencError);
  assert.throws(() => decodeYenc(Buffer.alloc(0)), /ybegin/);
  assert.ok(new YencError('x') instanceof Error);
});

test('LF-only Zeilenenden werden akzeptiert', () => {
  const data = randomBytes(300);
  const enc = Buffer.from(encodeYenc(data, { name: 'lf.bin', fileSize: 300 }).toString('latin1').replace(/\r\n/g, '\n'), 'latin1');
  const dec = decodeYenc(enc);
  assert.ok(dec.data.equals(data));
  assert.equal(dec.crcOk, true);
});

test('CRC im Test stimmt mit zlib.crc32 überein', () => {
  const data = randomBytes(1234);
  const enc = encodeYenc(data, { name: 'x', fileSize: 1234 });
  const hex = (crc32(data) >>> 0).toString(16).padStart(8, '0');
  assert.ok(enc.toString('latin1').includes(`crc32=${hex}`));
});

test('Benchmark: Decode-Durchsatz für 50 MB', () => {
  const size = 50 * 1024 * 1024;
  const data = randomBytes(size);
  const enc = encodeYenc(data, { name: 'big.bin', fileSize: size });
  // warm-up
  decodeYenc(enc.subarray(0, 1_000_000).length ? encodeYenc(data.subarray(0, 500_000), { name: 'w', fileSize: 500_000 }) : enc);
  const t0 = performance.now();
  const dec = decodeYenc(enc);
  const ms = performance.now() - t0;
  const mbps = (enc.length / 1024 / 1024) / (ms / 1000);
  console.log(`# yEnc-Decode: ${(enc.length / 1048576).toFixed(1)} MB kodiert in ${ms.toFixed(0)} ms = ${mbps.toFixed(0)} MB/s`);
  assert.equal(dec.crcOk, true);
  assert.ok(dec.data.equals(data));
});
