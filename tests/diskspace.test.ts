import { test } from 'node:test';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { planSpace, looksLikeArchive, volumeInfo, type SpaceInput } from '../src/diskspace.ts';

const GB = 1024 ** 3;
const base = (over: Partial<SpaceInput>): SpaceInput => ({
  jobs: [], freeDownload: 100 * GB, freeComplete: 100 * GB, sameVolume: true,
  reserve: 1 * GB, extract: true, deleteArchives: true, ...over,
});
const job = (id: string, remaining: number, total = remaining, archiveBytes = total, started = false, ignore = false) =>
  ({ id, started, remaining: remaining * GB, total: total * GB, archiveBytes: archiveBytes * GB, ignore });

test('passt: kein Urteil', () => {
  assert.deepEqual(planSpace(base({ jobs: [job('a', 40)] })), []); // 40 + 40 Entpacken + 1 ≤ 100
});

test('gleiches Laufwerk: Entpacken braucht den Platz ein zweites Mal', () => {
  const [v] = planSpace(base({ jobs: [job('a', 60)] })); // 60 + 60 + 1 > 100
  assert.equal(v.block, true);
  assert.equal(v.extractOnly, true);
  assert.equal(v.need, 121 * GB);
});

test('laufender Job: nur Warnung, wenn bloß das Entpacken knapp wird', () => {
  const [v] = planSpace(base({ jobs: [job('a', 30, 60, 60, true)] })); // laden 31 passt, Spitze 91… +60? 30+1+60 = 91 ≤ 100
  assert.equal(v, undefined);
  const [w] = planSpace(base({ jobs: [job('a', 50, 80, 80, true)] })); // 51 passt, 131 nicht
  assert.equal(w.block, false);
  assert.equal(w.extractOnly, true);
  const [x] = planSpace(base({ jobs: [job('a', 120, 150, 150, true)] })); // schon das Laden passt nicht
  assert.equal(x.block, true);
  assert.equal(x.extractOnly, false);
});

test('Jobs davor zählen mit; ohne Entpacken nur die Downloadgröße', () => {
  const r = planSpace(base({ jobs: [job('a', 40, 40, 0), job('b', 40, 40, 0), job('c', 30, 30, 0)] }));
  assert.deepEqual(r.map((v) => v.id), ['c']); // 40 + 40 + 30 + 1 > 100
  assert.deepEqual(planSpace(base({ extract: false, jobs: [job('a', 90)] })), []);
});

test('„Trotzdem laden“ blockiert nicht mehr, Hinweis bleibt', () => {
  const [v] = planSpace(base({ jobs: [job('a', 200, 200, 200, false, true)] }));
  assert.equal(v.block, false);
});

test('getrennte Laufwerke: Ziel zu klein → Hinweis zum Zielordner', () => {
  const [v] = planSpace(base({ sameVolume: false, freeDownload: 500 * GB, freeComplete: 20 * GB, jobs: [job('a', 50)] }));
  assert.equal(v.where, 'complete');
  assert.equal(v.block, true);
  assert.deepEqual(planSpace(base({ sameVolume: false, freeDownload: 500 * GB, freeComplete: 200 * GB, jobs: [job('a', 50)] })), []);
});

test('Archiv-Erkennung', () => {
  for (const n of ['film.part01.rar', 'film.r00', 'x.7z', 'x.zip', 'x.7z.001', 'a8f3c1d9e2b4', null]) assert.equal(looksLikeArchive(n), true, String(n));
  for (const n of ['film.mkv', 'setup.iso', 'info.nfo', 'x.sfv']) assert.equal(looksLikeArchive(n), false, n);
});

test('volumeInfo: liefert freien Platz, auch für noch nicht angelegte Ordner', async () => {
  const v = await volumeInfo(join(tmpdir(), 'gibt-es-nicht', 'tief', 'drin'));
  assert.ok(v && v.free > 0);
});

test('ein zu großer Job hält kleinere dahinter nicht auf', () => {
  const r = planSpace(base({ jobs: [job('riesig', 200), job('klein', 5)] }));
  assert.deepEqual(r.map((v) => [v.id, v.block]), [['riesig', true]]);
  const g = planSpace(base({ sameVolume: false, freeDownload: 100 * GB, jobs: [job('riesig', 200), job('klein', 5)] }));
  assert.deepEqual(g.map((v) => v.id), ['riesig']);
});
