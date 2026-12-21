// Statistik-Ansicht: Zeitraum-Auswahl (Monat, Jahr, gesamt) – reine Funktionen ohne DOM, getestet in tests/ui-stats.test.ts.
// Ein Zeitraum ist { kind: 'month', key: 'JJJJ-MM' } | { kind: 'year', key: 'JJJJ' } | { kind: 'all' }.

const ZERO = Object.freeze({ bytes: 0, done: 0, failed: 0 });

/** Monat „JJJJ-MM“ eines Datums (Ortszeit). */
export const monthKeyOf = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;

/** Monat um `delta` Monate verschoben. */
export function shiftMonth(key, delta) {
  const [y, m] = key.split('-').map(Number);
  return monthKeyOf(new Date(y, m - 1 + delta, 1));
}

/** Summe der Monate eines Zeitraums. */
export function aggregate(months, sel) {
  const t = { ...ZERO };
  for (const m of months) {
    if (sel.kind === 'month' && m.month !== sel.key) continue;
    if (sel.kind === 'year' && !m.month.startsWith(`${sel.key}-`)) continue;
    t.bytes += m.bytes; t.done += m.done; t.failed += m.failed;
  }
  return t;
}

/** Monate nach Jahren gruppiert, neuestes Jahr und neuester Monat zuerst, mit Jahressumme. */
export function groupByYear(months) {
  const years = new Map();
  for (const m of [...months].sort((a, b) => (a.month < b.month ? 1 : -1))) {
    const y = m.month.slice(0, 4);
    if (!years.has(y)) years.set(y, []);
    years.get(y).push(m);
  }
  return [...years].map(([year, list]) => ({ year, total: aggregate(list, { kind: 'all' }), months: list }));
}

/** Auswahlmöglichkeiten: gesamt, Jahre, Monate (der laufende Monat immer dabei). */
export function periodOptions(months, now = new Date(), selected = null) {
  const cur = monthKeyOf(now);
  const keys = new Set(months.map((m) => m.month));
  keys.add(cur);
  // Auch eine leere Periode aus Diagramm oder Pfeilnavigation bleibt auswählbar.
  if (selected?.kind === 'month') keys.add(selected.key);
  const monthKeys = [...keys].sort().reverse();
  const years = new Set(monthKeys.map((k) => k.slice(0, 4)));
  if (selected?.kind === 'year') years.add(selected.key);
  return {
    all: { kind: 'all' },
    years: [...years].sort().reverse().map((key) => ({ kind: 'year', key })),
    months: monthKeys.map((key) => ({ kind: 'month', key })),
  };
}

/** Zeitraum als Text für ein <select>-value und zurück. */
export const selToValue = (sel) => (sel.kind === 'all' ? 'all' : `${sel.kind}:${sel.key}`);
export function valueToSel(v) {
  if (v === 'all') return { kind: 'all' };
  const [kind, key] = String(v).split(':');
  if (kind === 'year' && /^\d{4}$/.test(key)) return { kind, key };
  if (kind === 'month' && /^\d{4}-(0[1-9]|1[0-2])$/.test(key)) return { kind, key };
  return null;
}

/**
 * Die 12 Monate des Diagramms: ein gewähltes Jahr zeigt Januar bis Dezember; sonst die letzten 12 Monate
 * bis heute – es sei denn, der gewählte Monat liegt davor, dann dessen Kalenderjahr.
 */
export function chartMonths(sel, now = new Date()) {
  const cur = monthKeyOf(now);
  const yearMonths = (y) => Array.from({ length: 12 }, (_, i) => `${y}-${String(i + 1).padStart(2, '0')}`);
  if (sel.kind === 'year') return yearMonths(sel.key);
  const rolling = Array.from({ length: 12 }, (_, i) => shiftMonth(cur, i - 11));
  if (sel.kind === 'month' && sel.key < rolling[0]) return yearMonths(sel.key.slice(0, 4));
  return rolling;
}

/**
 * Grenzen der Pfeilnavigation `{ first, last }` (Monate „JJJJ-MM“). `last` ist der laufende Monat. `first` ist der
 * frühere von: ältester Monat mit Daten, erster Monat des Diagramms (ohne Daten: der erste Monat des Diagramms).
 * Die Auswahlliste spielt keine Rolle – ein gewählter leerer Zeitraum verschiebt die Grenze nicht.
 * Bei einer Jahresauswahl zeigt das Diagramm das gewählte Jahr selbst; dann zählt das Diagramm der letzten 12 Monate.
 */
export function navRange(months, sel, now = new Date()) {
  const chartFirst = chartMonths(sel.kind === 'month' ? sel : { kind: 'all' }, now)[0];
  const dataFirst = months.reduce((a, m) => (a === null || m.month < a ? m.month : a), null);
  return { first: dataFirst !== null && dataFirst < chartFirst ? dataFirst : chartFirst, last: monthKeyOf(now) };
}

/** Liegt ein Monat oder Jahr innerhalb der Navigationsgrenzen? (`null` und „gesamt“: nein) */
export function inNavRange(x, range) {
  if (x?.kind === 'month') return x.key >= range.first && x.key <= range.last;
  if (x?.kind === 'year') return x.key >= range.first.slice(0, 4) && x.key <= range.last.slice(0, 4);
  return false;
}

/** Zeitraum einen Schritt vor (`+1`) oder zurück (`-1`); „gesamt“ hat keinen Nachbarn (`null`). */
export function stepPeriod(sel, delta) {
  if (sel.kind === 'month') return { kind: 'month', key: shiftMonth(sel.key, delta) };
  if (sel.kind === 'year') return { kind: 'year', key: String(Number(sel.key) + delta) };
  return null;
}

/** Ist ein Monat Teil des gewählten Zeitraums (zum Hervorheben)? */
export function inPeriod(monthKey, sel) {
  if (sel.kind === 'month') return monthKey === sel.key;
  if (sel.kind === 'year') return monthKey.startsWith(`${sel.key}-`);
  return false;
}
