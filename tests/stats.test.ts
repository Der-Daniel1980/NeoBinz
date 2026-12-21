import assert from 'node:assert/strict';
import { test } from 'node:test';
import { addBytes, addJob, emptyStats, mergeStats, monthKey, normalizeStats, seedFromHistory, statsView } from '../src/stats.ts';

const ms = (y: number, mo: number, d: number) => new Date(y, mo - 1, d, 12).getTime();

test('Statistik zählt je Monat und insgesamt', () => {
  const s = emptyStats(ms(2026, 1, 1));
  addBytes(s, 1000, ms(2026, 11, 3));
  addBytes(s, 500, ms(2026, 11, 30));
  addBytes(s, 0, ms(2026, 11, 30));
  addBytes(s, 7, ms(2026, 12, 1));
  addJob(s, true, ms(2026, 11, 3));
  addJob(s, false, ms(2026, 12, 1));
  assert.equal(monthKey(ms(2026, 12, 1)), '2026-12');
  const v = statsView(s);
  assert.deepEqual(v.total, { bytes: 1507, done: 1, failed: 1 });
  assert.deepEqual(v.months, [
    { month: '2026-12', bytes: 7, done: 0, failed: 1 },
    { month: '2026-11', bytes: 1500, done: 1, failed: 0 },
  ]);
});

test('Statistik: Speichern/Laden und ungültige Eingaben', () => {
  const s = emptyStats(42);
  addBytes(s, 10, ms(2025, 3, 5));
  addJob(s, true, ms(2025, 3, 5));
  assert.deepEqual(normalizeStats(JSON.parse(JSON.stringify(s))), s);
  const p = normalizeStats({ since: 5, months: { '2026-13': { bytes: 1 }, abc: { bytes: 1 }, '2026-02': { bytes: -4, done: 'x', failed: 2.7 }, '2026-03': 9, '2026-04': {} } });
  assert.equal(p?.since, 5);
  assert.deepEqual(p?.months, { '2026-02': { bytes: 0, done: 0, failed: 2 } });
  assert.equal(normalizeStats([1, 2]), null);
  assert.equal(normalizeStats({ months: [] }), null);
  assert.equal(normalizeStats(null), null);
});

test('Statistik: erste Füllung aus dem Verlauf, Import zählt nicht doppelt', () => {
  const h = [
    { status: 'done', sizeBytes: 300, completedAt: ms(2026, 10, 2) },
    { status: 'failed', sizeBytes: 50, completedAt: ms(2026, 10, 9) },
    { status: 'done', sizeBytes: 20, completedAt: ms(2026, 12, 9) },
    { status: 'done', sizeBytes: 20 },
  ];
  let s = seedFromHistory(h, ms(2026, 12, 20));
  assert.equal(s.since, ms(2026, 10, 2));
  assert.deepEqual(s.months['2026-10'], { bytes: 350, done: 1, failed: 1 });
  const other = emptyStats(ms(2025, 1, 1));
  addBytes(other, 1000, ms(2026, 10, 2));
  addBytes(other, 5, ms(2025, 6, 1));
  s = mergeStats(mergeStats(s, other), other);
  assert.equal(s.since, ms(2025, 1, 1));
  assert.deepEqual(s.months['2026-10'], { bytes: 1000, done: 1, failed: 1 });
  assert.equal(s.months['2025-06'].bytes, 5);
  assert.equal(s.months['2026-12'].bytes, 20);
  assert.deepEqual(seedFromHistory('kaputt').months, {});
});
