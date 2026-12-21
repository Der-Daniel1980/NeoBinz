// Download-Statistik: geladene Datenmenge und Anzahl Downloads je Monat (Datei stats.json im Datenordner).
// Der Datenordner bleibt bei Updates erhalten; Export/Import nimmt die Statistik als eigenen Bereich mit.
// Gleiche Logik in Rust: rust/app/src/stats.rs

export interface MonthStats {
  /** tatsächlich von den Servern geladene Bytes (Netzwerk) */
  bytes: number;
  /** fertige Downloads */
  done: number;
  /** fehlgeschlagene Downloads */
  failed: number;
}

export interface Stats {
  version: 1;
  /** Beginn der Aufzeichnung (ms) */
  since: number;
  /** Schlüssel „JJJJ-MM“ (Ortszeit) */
  months: Record<string, MonthStats>;
}

export interface StatsView {
  since: number;
  total: MonthStats;
  /** neuester Monat zuerst */
  months: Array<MonthStats & { month: string }>;
}

const MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;

/** Monat „JJJJ-MM“ in Ortszeit. */
export function monthKey(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
}

export function emptyStats(now = Date.now()): Stats {
  return { version: 1, since: now, months: {} };
}

const count = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.floor(v) : 0);

/** Liest eine gespeicherte oder importierte Statistik; Ungültiges wird verworfen. null, wenn es keine Statistik ist. */
export function normalizeStats(raw: unknown): Stats | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const r = raw as any;
  if (!r.months || typeof r.months !== 'object' || Array.isArray(r.months)) return null;
  const months: Record<string, MonthStats> = {};
  for (const [k, v] of Object.entries(r.months)) {
    if (!MONTH_RE.test(k) || !v || typeof v !== 'object') continue;
    const m = { bytes: count((v as any).bytes), done: count((v as any).done), failed: count((v as any).failed) };
    if (m.bytes || m.done || m.failed) months[k] = m;
  }
  return { version: 1, since: count(r.since) || Date.now(), months };
}

function month(s: Stats, ms: number): MonthStats {
  const k = monthKey(ms);
  return (s.months[k] ??= { bytes: 0, done: 0, failed: 0 });
}

export function addBytes(s: Stats, n: number, ms = Date.now()): void {
  if (n > 0) month(s, ms).bytes += Math.floor(n);
}

export function addJob(s: Stats, success: boolean, ms = Date.now()): void {
  const m = month(s, ms);
  if (success) m.done++; else m.failed++;
}

/** Erste Statistik aus dem bisherigen Verlauf (Größe der Downloads als Datenmenge). */
export function seedFromHistory(history: unknown, now = Date.now()): Stats {
  const s = emptyStats(now);
  if (!Array.isArray(history)) return s;
  for (const h of history) {
    const at = count(h?.completedAt);
    if (!at) continue;
    addBytes(s, count(h?.sizeBytes), at);
    addJob(s, h?.status === 'done', at);
    if (at < s.since) s.since = at;
  }
  return s;
}

/** Übernimmt eine importierte Statistik: je Monat der größere Wert (zweimal importieren zählt nicht doppelt). */
export function mergeStats(local: Stats, incoming: Stats): Stats {
  const out: Stats = { version: 1, since: Math.min(local.since, incoming.since), months: { ...local.months } };
  for (const [k, v] of Object.entries(incoming.months)) {
    const l = out.months[k];
    out.months[k] = l ? { bytes: Math.max(l.bytes, v.bytes), done: Math.max(l.done, v.done), failed: Math.max(l.failed, v.failed) } : { ...v };
  }
  return out;
}

export function statsView(s: Stats): StatsView {
  const months = Object.entries(s.months)
    .map(([month, m]) => ({ month, ...m }))
    .sort((a, b) => (a.month < b.month ? 1 : a.month > b.month ? -1 : 0));
  const total = months.reduce((t, m) => ({ bytes: t.bytes + m.bytes, done: t.done + m.done, failed: t.failed + m.failed }), { bytes: 0, done: 0, failed: 0 });
  return { since: s.since, total, months };
}
