import assert from 'node:assert/strict';
import { test } from 'node:test';
// @ts-ignore – reines JS-Modul der Oberfläche
import { aggregate, chartMonths, groupByYear, inPeriod, periodOptions, selToValue, shiftMonth, valueToSel } from '../ui/stats-view.js';

const months = [
  { month: '2026-12', bytes: 10, done: 1, failed: 0 },
  { month: '2026-11', bytes: 20, done: 2, failed: 1 },
  { month: '2025-03', bytes: 5, done: 1, failed: 0 },
];
const now = new Date(2026, 11, 21);

test('Statistik-Ansicht: Summen je Monat, Jahr und gesamt', () => {
  assert.deepEqual(aggregate(months, { kind: 'month', key: '2026-11' }), { bytes: 20, done: 2, failed: 1 });
  assert.deepEqual(aggregate(months, { kind: 'month', key: '2026-10' }), { bytes: 0, done: 0, failed: 0 });
  assert.deepEqual(aggregate(months, { kind: 'year', key: '2026' }), { bytes: 30, done: 3, failed: 1 });
  assert.deepEqual(aggregate(months, { kind: 'all' }), { bytes: 35, done: 4, failed: 1 });
  const g = groupByYear([...months].reverse());
  assert.deepEqual(g.map((y: any) => [y.year, y.total.bytes, y.months.map((m: any) => m.month)]), [
    ['2026', 30, ['2026-12', '2026-11']],
    ['2025', 5, ['2025-03']],
  ]);
});

test('Statistik-Ansicht: Auswahlliste und Werte', () => {
  const o = periodOptions(months.slice(1), now);
  assert.deepEqual(o.years.map((y: any) => y.key), ['2026', '2025']);
  assert.deepEqual(o.months.map((m: any) => m.key), ['2026-12', '2026-11', '2025-03'], 'laufender Monat immer dabei');
  for (const sel of [{ kind: 'all' }, { kind: 'year', key: '2025' }, { kind: 'month', key: '2026-02' }]) {
    assert.deepEqual(valueToSel(selToValue(sel)), sel);
  }
  assert.equal(valueToSel('month:2026-13'), null);
  assert.equal(valueToSel('year:abc'), null);
  assert.equal(valueToSel('quatsch'), null);
});

test('Statistik-Ansicht: Monate des Diagramms und Hervorhebung', () => {
  assert.equal(shiftMonth('2026-01', -1), '2025-12');
  const rolling = chartMonths({ kind: 'all' }, now);
  assert.equal(rolling.length, 12);
  assert.equal(rolling[0], '2026-01');
  assert.equal(rolling[11], '2026-12');
  assert.deepEqual(chartMonths({ kind: 'month', key: '2026-05' }, now), rolling, 'Monat im Fenster: rollierend');
  const old = chartMonths({ kind: 'month', key: '2025-03' }, now);
  assert.equal(old[0], '2025-01');
  assert.equal(old[11], '2025-12');
  assert.deepEqual(chartMonths({ kind: 'year', key: '2024' }, now)[5], '2024-06');
  assert.ok(inPeriod('2026-11', { kind: 'year', key: '2026' }));
  assert.ok(inPeriod('2026-11', { kind: 'month', key: '2026-11' }));
  assert.ok(!inPeriod('2026-11', { kind: 'month', key: '2026-12' }));
  assert.ok(!inPeriod('2026-11', { kind: 'all' }));
});
