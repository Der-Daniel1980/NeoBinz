import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { deobfuscate, isPar2File, parsePar2, releaseBase, safeRename } from '../src/par2.ts';

const PAR2 = process.env.NEOBINZ_TEST_PAR2 ?? (process.platform === 'win32' ? fileURLToPath(new URL('../tools/par2/par2.exe', import.meta.url)) : 'par2');
const HAVE_PAR2 = existsSync(PAR2);
const temps: string[] = [];

async function tmp(): Promise<string> {
  const d = await mkdtemp(join(os.tmpdir(), 'neobinz-par2-'));
  temps.push(d);
  return d;
}
after(async () => { for (const d of temps) await rm(d, { recursive: true, force: true }).catch(() => {}); });

const md5 = (b: Buffer) => createHash('md5').update(b).digest('hex');

/** Legt Datendateien + par2-Satz (Index + Volumes) in einem neuen Ordner an. */
async function makeSet(redundancy = 30): Promise<{ dir: string; data: Record<string, Buffer> }> {
  const dir = await tmp();
  const data: Record<string, Buffer> = {
    'Release.Name.mkv': randomBytes(300_000),
    'readme.nfo': randomBytes(5_000),
  };
  for (const [n, b] of Object.entries(data)) await writeFile(join(dir, n), b);
  const r = spawnSync(PAR2, ['c', '-q', '-s20000', `-r${redundancy}`, '--', 'Release.Name.par2', ...Object.keys(data)], { cwd: dir, encoding: 'utf8' });
  assert.equal(r.status, 0, `par2 create fehlgeschlagen: ${r.stdout}${r.stderr}${r.error?.message ?? ''}`);
  return { dir, data };
}

describe('parsePar2', { skip: !HAVE_PAR2 && 'par2-Binary fehlt' }, () => {
  it('liest Index- und Volume-Dateien', async () => {
    const { dir, data } = await makeSet();
    const files = await readdir(dir);
    const index = files.find((f) => /^Release\.Name\.par2$/i.test(f))!;
    const vol = files.find((f) => /\.vol\d+\+\d+\.par2$/i.test(f))!;
    assert.ok(index && vol);
    const info = parsePar2(await readFile(join(dir, index)));
    assert.equal(info.isPar2, true);
    assert.equal(info.setId.length, 32);
    assert.equal(info.recoveryBlocks, 0);
    assert.deepEqual(info.files.map((f) => f.name).sort(), Object.keys(data).sort());
    const mkv = info.files.find((f) => f.name === 'Release.Name.mkv')!;
    assert.equal(mkv.size, data['Release.Name.mkv'].length);
    assert.equal(mkv.md5_16k, md5(data['Release.Name.mkv'].subarray(0, 16384)));
    const nfo = info.files.find((f) => f.name === 'readme.nfo')!;
    assert.equal(nfo.md5, md5(data['readme.nfo']));
    assert.equal(nfo.md5_16k, md5(data['readme.nfo'])); // kleiner als 16 KiB
    const vinfo = parsePar2(await readFile(join(dir, vol)));
    assert.ok(vinfo.recoveryBlocks > 0);
    assert.equal(vinfo.setId, info.setId);
    assert.equal(await isPar2File(join(dir, index)), true);
    assert.equal(await isPar2File(join(dir, 'readme.nfo')), false);
  });

  it('ist tolerant gegenüber Müll, kaputten Paketen und Abschneiden', async () => {
    const { dir } = await makeSet();
    const index = (await readdir(dir)).find((f) => /^Release\.Name\.par2$/i.test(f))!;
    const buf = await readFile(join(dir, index));
    const damaged = Buffer.from(buf);
    damaged[100] ^= 0xff; // erstes Paket: MD5 stimmt nicht mehr
    const withGarbage = Buffer.concat([randomBytes(777), damaged, randomBytes(33)]);
    const info = parsePar2(withGarbage);
    assert.equal(info.isPar2, true);
    assert.ok(info.files.length >= 1, 'mindestens ein unbeschädigtes FileDesc-Paket wird gefunden');
    // abgeschnitten
    assert.doesNotThrow(() => parsePar2(buf.subarray(0, Math.floor(buf.length / 2))));
    // kein par2
    const none = parsePar2(randomBytes(500));
    assert.equal(none.isPar2, false);
    assert.equal(none.files.length, 0);
    assert.equal(parsePar2(Buffer.alloc(0)).isPar2, false);
  });
});

describe('deobfuscate', { skip: !HAVE_PAR2 && 'par2-Binary fehlt' }, () => {
  it('stellt Namen aus par2 wieder her, auch für verschleierte par2-Dateien', async () => {
    const { dir, data } = await makeSet();
    const original = await readdir(dir);
    const hex = () => randomBytes(16).toString('hex');
    const mapping = new Map<string, string>();
    for (const f of original) {
      const isPar = /\.par2$/i.test(f);
      const h = f === 'Release.Name.mkv' || f === 'readme.nfo' ? hex() : isPar && /vol/i.test(f) ? hex() + '.par2' : hex();
      mapping.set(f, h);
      await rename(join(dir, f), join(dir, h));
    }
    const logs: string[] = [];
    const renames = await deobfuscate(dir, (m) => logs.push(m));
    assert.ok(renames.length >= 2);
    const after = (await readdir(dir)).sort();
    assert.ok(after.includes('Release.Name.mkv'));
    assert.ok(after.includes('readme.nfo'));
    assert.ok(after.includes('Release.Name.par2'), `index-par2 fehlt: ${after.join(',')}`);
    assert.ok(after.some((f) => /^Release\.Name\.vol\d+\+\d+\.par2$/.test(f)), `vol-par2 fehlt: ${after.join(',')}`);
    assert.deepEqual(await readFile(join(dir, 'Release.Name.mkv')), data['Release.Name.mkv']);
    assert.equal(after.length, original.length);
    // zweiter Lauf: nichts mehr zu tun
    assert.deepEqual(await deobfuscate(dir, () => {}), []);
  });

  it('überschreibt nie eine vorhandene andere Datei', async () => {
    const { dir, data } = await makeSet();
    for (const f of await readdir(dir)) if (/\.par2$/i.test(f) && !/^Release\.Name\.par2$/.test(f)) await rm(join(dir, f));
    await rename(join(dir, 'readme.nfo'), join(dir, 'abcdef0123456789'));
    const other = Buffer.from('anderer Inhalt');
    await writeFile(join(dir, 'readme.nfo'), other); // Ziel belegt, aber andere Datei
    const renames = await deobfuscate(dir, () => {});
    assert.ok(!renames.some((r) => r.from === 'abcdef0123456789'));
    assert.deepEqual(await readFile(join(dir, 'readme.nfo')), other);
    assert.deepEqual(await readFile(join(dir, 'abcdef0123456789')), data['readme.nfo']);
  });

  it('benennt reine Groß-/Kleinschreibungs-Unterschiede um', async () => {
    const { dir } = await makeSet();
    await rename(join(dir, 'Release.Name.mkv'), join(dir, 'release.name.MKV'));
    const renames = await deobfuscate(dir, () => {});
    assert.ok(renames.some((r) => r.to === 'Release.Name.mkv'));
    assert.ok((await readdir(dir)).includes('Release.Name.mkv'));
  });

  it('macht ohne par2 nichts', async () => {
    const dir = await tmp();
    await writeFile(join(dir, 'x.bin'), randomBytes(100));
    assert.deepEqual(await deobfuscate(dir, () => {}), []);
  });
});

describe('Hilfsfunktionen', () => {
  it('releaseBase', () => {
    assert.equal(releaseBase('Film.2020.mkv'), 'Film.2020');
    assert.equal(releaseBase('abc.part01.rar'), 'abc');
    assert.equal(releaseBase('abc.7z.001'), 'abc');
  });
  it('safeRename: Case-only und Kollision', async () => {
    const dir = await tmp();
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'Abc.txt'), 'a');
    assert.equal(await safeRename(dir, 'Abc.txt', 'abc.txt'), true);
    assert.ok((await readdir(dir)).includes('abc.txt'));
    await writeFile(join(dir, 'zzz.txt'), 'z');
    assert.equal(await safeRename(dir, 'zzz.txt', 'abc.txt'), false);
    assert.equal(await readFile(join(dir, 'abc.txt'), 'utf8'), 'a');
  });
});
