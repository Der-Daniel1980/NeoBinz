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

test('0.7.2: Lücken der Monats- und Jahresauswahl bleiben bei Aktualisierung wählbar', () => {
  const sparse = [months[0], { ...months[2], month: '2024-01' }];
  const missingMonth = { kind: 'month', key: '2026-11' };
  const missingYear = { kind: 'year', key: '2025' };
  assert.ok(periodOptions(sparse, now, missingMonth).months.some((x: any) => x.key === missingMonth.key));
  assert.ok(periodOptions(sparse, now, missingYear).years.some((x: any) => x.key === missingYear.key));
  for (const sel of [missingMonth, missingYear]) {
    assert.deepEqual(aggregate(sparse, sel), { bytes: 0, done: 0, failed: 0 });
  }
});

test('0.7.2: Aktualisieren bei fokussierter Zeitraumwahl lässt die aktive Leiste stehen', async () => {
  const { readFileSync } = await import('node:fs');
  const { runInNewContext } = await import('node:vm');
  const helpers = await import('../ui/stats-view.js');
  const source = readFileSync(new URL('../ui/app.js', import.meta.url), 'utf8');
  const selected = { id: 'statsPeriod' };
  let refresh!: () => void;
  let requests = 0, updates = 0;
  const body = {
    firstElementChild: { contains: (el: unknown) => el === selected },
    childElementCount: 1,
    append: () => { updates++; },
    replaceChildren: () => assert.fail('Zeitraumauswahl ersetzt'),
  };
  const ctx = {
    ...helpers, S: { tab: 'stats' }, document: { activeElement: selected },
    setInterval: (cb: () => void) => { refresh = cb; },
    api: async () => { requests++; return { since: 1, total: { bytes: 35 }, months }; },
    $: () => body, h: () => ({ style: {} }), t: String, locale: () => 'de-DE', num: String, fmtBytes: String,
  };
  runInNewContext(source.slice(source.indexOf('let statsLoadedAt'), source.indexOf('// ----------------', source.indexOf('function renderStats'))), ctx);
  refresh();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(requests, 1);
  assert.equal(updates, 1);
});
