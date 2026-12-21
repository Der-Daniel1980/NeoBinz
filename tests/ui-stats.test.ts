import assert from 'node:assert/strict';
import { test } from 'node:test';
// @ts-ignore – reines JS-Modul der Oberfläche
import { aggregate, chartMonths, groupByYear, inNavRange, inPeriod, navRange, periodOptions, selToValue, shiftMonth, stepPeriod, valueToSel } from '../ui/stats-view.js';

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

test('0.7.3 D5: Grenzen der Pfeile aus Daten und Diagramm, nicht aus der Auswahl', () => {
  const only = [{ month: '2026-12', bytes: 1, done: 1, failed: 0 }];
  // Daten nur 12/2026: das Diagramm beginnt im Januar 2026 – dort liegt die untere Grenze, egal was gewählt ist
  for (const key of ['2026-12', '2026-04', '2026-03', '2026-01']) {
    assert.deepEqual(navRange(only, { kind: 'month', key }, now), { first: '2026-01', last: '2026-12' }, key);
  }
  assert.deepEqual(navRange(only, { kind: 'all' }, now), { first: '2026-01', last: '2026-12' });
  assert.deepEqual(navRange(only, { kind: 'year', key: '2026' }, now), { first: '2026-01', last: '2026-12' });
  // ohne Daten: der erste Monat des Diagramms
  assert.deepEqual(navRange([], { kind: 'month', key: '2026-12' }, now), { first: '2026-01', last: '2026-12' });
  // ältere Daten: der älteste Datenmonat; im Diagramm seines Jahres dessen Januar
  assert.equal(navRange(months, { kind: 'month', key: '2026-12' }, now).first, '2025-03');
  assert.equal(navRange(months, { kind: 'month', key: '2025-06' }, now).first, '2025-01');
  assert.equal(navRange(months, { kind: 'year', key: '2025' }, now).first, '2025-03');
  // Daten nur in der Zukunft verschieben die untere Grenze nicht nach vorn
  assert.equal(navRange([{ month: '2027-03', bytes: 1, done: 1, failed: 0 }], { kind: 'month', key: '2026-12' }, now).first, '2026-01');
  const r = { first: '2025-03', last: '2026-12' };
  assert.ok(inNavRange({ kind: 'month', key: '2025-03' }, r) && inNavRange({ kind: 'month', key: '2026-12' }, r));
  assert.ok(!inNavRange({ kind: 'month', key: '2025-02' }, r) && !inNavRange({ kind: 'month', key: '2027-01' }, r));
  assert.ok(inNavRange({ kind: 'year', key: '2025' }, r) && inNavRange({ kind: 'year', key: '2026' }, r));
  assert.ok(!inNavRange({ kind: 'year', key: '2024' }, r) && !inNavRange({ kind: 'year', key: '2027' }, r));
  assert.ok(!inNavRange(null, r) && !inNavRange({ kind: 'all' }, r));
  assert.deepEqual(stepPeriod({ kind: 'month', key: '2026-01' }, -1), { kind: 'month', key: '2025-12' });
  assert.deepEqual(stepPeriod({ kind: 'year', key: '2026' }, 1), { kind: 'year', key: '2027' });
  assert.equal(stepPeriod({ kind: 'all' }, 1), null);
});

/** Echte Handler aus ui/app.js (renderStats, selectPeriod) mit einem nachgebildeten DOM; „heute“ ist fest. */
async function statsUi(monthKeys: string[], today: [number, number, number] = [2026, 11, 21]) {
  const { readFileSync } = await import('node:fs');
  const { runInNewContext } = await import('node:vm');
  const helpers = await import('../ui/stats-view.js');
  const source = readFileSync(new URL('../ui/app.js', import.meta.url), 'utf8');
  let controls: any[] = [];
  const S: any = { tab: 'stats', statsData: { since: 1, total: { bytes: 1024 * monthKeys.length }, months: monthKeys.map((month) => ({ month, bytes: 1024, done: 1, failed: 0 })) } };
  const body = { replaceChildren() {} };
  class FixedDate extends Date { constructor(...a: any[]) { super(...((a.length ? a : today) as [number, number, number])); } }
  const ctx: any = {
    ...helpers, S, document: { activeElement: null }, Date: FixedDate, locale: () => 'de-DE', num: String, fmtBytes: String, t: (k: string) => k,
    $: () => body, setInterval: () => {}, api: async () => S.statsData,
    h: (tag: string, attrs: any, ...kids: any[]) => { const el = { ...attrs, tag, kids, style: {} }; controls.push(el); return el; },
  };
  runInNewContext(source.slice(source.indexOf('let statsLoadedAt'), source.indexOf('// ----------------', source.indexOf('function renderStats'))), ctx);
  const button = (name: 'prev' | 'next') => controls.find((c) => c.title === `st.${name}`);
  const cols = () => controls.filter((c) => typeof c.class === 'string' && c.class.startsWith('stat-col'));
  const ui = {
    sel: () => (S.statsSel.kind === 'all' ? 'all' : S.statsSel.key as string),
    /** Zeitraum direkt wählen (wie die Auswahlliste); ohne Argument: erster Aufruf mit dem laufenden Monat */
    show(sel?: { kind: string; key?: string }) { controls = []; if (sel) ctx.selectPeriod(sel); else { S.statsSel = undefined; ctx.renderStats(body); } return ui; },
    disabled: (name: 'prev' | 'next') => !!button(name).disabled,
    /** Pfeil anklicken; ein gesperrter Pfeil löst nichts aus */
    click(name: 'prev' | 'next') { const el = button(name); assert.ok(!el.disabled, `${name} ist gesperrt bei ${ui.sel()}`); controls = []; el.onclick(); return ui.sel(); },
    /** Balken eines Monats („JJJJ-MM“) anklicken */
    bar(key: string) {
      const i = helpers.chartMonths(S.statsSel, new FixedDate()).indexOf(key);
      assert.ok(i >= 0, `${key} steht nicht im Diagramm`);
      const el = cols()[i];
      assert.equal(typeof el.onclick, 'function', `Balken ${key} ist nicht anklickbar`);
      controls = [];
      el.onclick();
      return ui.sel();
    },
    barClickable: (key: string) => typeof cols()[helpers.chartMonths(S.statsSel, new FixedDate()).indexOf(key)]?.onclick === 'function',
    /** Knopf „Diesen Monat“ (fehlt, wenn der laufende Monat gewählt ist) */
    thisMonth: () => controls.find((c) => c.kids?.includes('st.thisMonth')),
    tiles: () => controls.filter((c) => c.class === 'stat-value').map((c) => c.kids[0]),
  };
  return ui.show();
}

test('0.7.3 D6: Pfeile gehen durch leere Monate und Jahre (echte Klick-Handler)', async () => {
  const ui = await statsUi(['2026-12', '2026-10', '2024-01']);
  assert.equal(ui.sel(), '2026-12');
  assert.equal(ui.click('prev'), '2026-11', 'leerer Monat bleibt gewählt');
  assert.deepEqual(ui.tiles().slice(0, 3), ['0', '0', '0'], 'leerer Monat zeigt Nullwerte');
  assert.equal(ui.click('prev'), '2026-10');
  assert.equal(ui.click('next'), '2026-11');
  assert.equal(ui.click('next'), '2026-12');
  // Jahre: 2025 ist leer und trotzdem erreichbar
  ui.show({ kind: 'year', key: '2026' });
  assert.equal(ui.click('prev'), '2025');
  assert.deepEqual(ui.tiles().slice(0, 3), ['0', '0', '0']);
  assert.equal(ui.click('prev'), '2024');
  assert.equal(ui.click('next'), '2025');
  assert.equal(ui.click('next'), '2026');
});

test('0.7.3 D6: Balken wählen auch leere Monate; Monate in der Zukunft sind nicht anklickbar', async () => {
  const ui = await statsUi(['2026-12', '2026-10', '2024-01']);
  assert.equal(ui.bar('2026-11'), '2026-11');
  assert.equal(ui.bar('2026-03'), '2026-03');
  assert.equal(ui.bar('2026-10'), '2026-10');
  // Jahresdiagramm 2024 mit leeren Monaten
  ui.show({ kind: 'year', key: '2024' });
  assert.equal(ui.bar('2024-07'), '2024-07');
  assert.equal(ui.click('prev'), '2024-06');
  // am 1.1.2027 zeigt das Jahresdiagramm 2027 elf Monate der Zukunft
  const jan = await statsUi(['2026-12'], [2027, 0, 1]);
  jan.show({ kind: 'year', key: '2027' });
  assert.ok(jan.barClickable('2027-01'));
  assert.ok(!jan.barClickable('2027-02'));
});

test('0.7.3 D5/D6: Daten nur 12/2026 – März im Diagramm, „Weiter“ auf April, „Zurück“ führt wieder auf März', async () => {
  const ui = await statsUi(['2026-12']);
  assert.equal(ui.bar('2026-03'), '2026-03');
  assert.equal(ui.click('next'), '2026-04');
  assert.ok(!ui.disabled('prev'), '„Zurück“ ist nicht gesperrt');
  assert.equal(ui.click('prev'), '2026-03');
  // bis zum ersten Monat des Diagramms, dort ist Schluss – die leere Auswahl verschiebt die Grenze nicht
  assert.equal(ui.click('prev'), '2026-02');
  assert.equal(ui.click('prev'), '2026-01');
  assert.ok(ui.disabled('prev'));
  assert.equal(ui.click('next'), '2026-02');
  assert.ok(!ui.disabled('prev'));
});

test('0.7.3 D6: „Diesen Monat“ führt aus jedem Zeitraum zurück', async () => {
  const ui = await statsUi(['2026-12', '2026-10', '2024-01']);
  assert.equal(ui.thisMonth(), undefined, 'im laufenden Monat gibt es den Knopf nicht');
  for (const sel of [{ kind: 'month', key: '2026-11' }, { kind: 'month', key: '2024-01' }, { kind: 'year', key: '2025' }, { kind: 'all' }]) {
    ui.show(sel);
    const b = ui.thisMonth();
    assert.ok(b, JSON.stringify(sel));
    b.onclick();
    assert.equal(ui.sel(), '2026-12');
  }
});

test('0.7.3 D6: gesperrte Pfeile an beiden Enden', async () => {
  const ui = await statsUi(['2026-12', '2026-10', '2024-01']);
  // oberes Ende: laufender Monat bzw. laufendes Jahr
  assert.ok(ui.disabled('next') && !ui.disabled('prev'));
  ui.show({ kind: 'year', key: '2026' });
  assert.ok(ui.disabled('next') && !ui.disabled('prev'));
  // unteres Ende: ältester Datenmonat (Januar 2024) bzw. dessen Jahr
  ui.show({ kind: 'month', key: '2024-02' });
  assert.equal(ui.click('prev'), '2024-01');
  assert.ok(ui.disabled('prev') && !ui.disabled('next'));
  ui.show({ kind: 'year', key: '2024' });
  assert.ok(ui.disabled('prev') && !ui.disabled('next'));
  // „gesamt“ hat keine Nachbarn
  ui.show({ kind: 'all' });
  assert.ok(ui.disabled('prev') && ui.disabled('next'));
  // 35 Schritte von 12/2026 bis 01/2024, dann gesperrt
  ui.show({ kind: 'month', key: '2026-12' });
  let n = 0;
  while (!ui.disabled('prev')) { ui.click('prev'); n++; }
  assert.equal(n, 35);
  assert.equal(ui.sel(), '2024-01');
  // ohne Daten: der erste Monat des Diagramms ist die untere Grenze
  const empty = await statsUi([]);
  assert.ok(empty.disabled('next') && !empty.disabled('prev'));
  n = 0;
  while (!empty.disabled('prev')) { empty.click('prev'); n++; }
  assert.equal(n, 11);
  assert.equal(empty.sel(), '2026-01');
});
