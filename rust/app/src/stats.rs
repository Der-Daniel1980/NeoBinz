//! Download-Statistik: geladene Datenmenge und Anzahl Downloads je Monat (Datei `stats.json` im Datenordner).
//! Der Datenordner bleibt bei Updates erhalten; Export/Import nimmt die Statistik als eigenen Bereich mit.
//! Spezifikation: `src/stats.ts` (Node) und `tests/stats.test.ts`.

use chrono::{Datelike, Local, TimeZone};
use serde::Serialize;
use serde_json::{Map, Value, json};
use std::collections::BTreeMap;

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize)]
pub struct MonthStats {
    /// tatsächlich von den Servern geladene Bytes (Netzwerk)
    pub bytes: u64,
    /// fertige Downloads
    pub done: u64,
    /// fehlgeschlagene Downloads
    pub failed: u64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Stats {
    /// Beginn der Aufzeichnung (ms)
    pub since: u64,
    /// Schlüssel „JJJJ-MM“ (Ortszeit)
    pub months: BTreeMap<String, MonthStats>,
}

pub fn now_ms() -> u64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

/// Monat „JJJJ-MM“ in Ortszeit.
pub fn month_key(ms: u64) -> String {
    let d = Local.timestamp_millis_opt(ms.min(i64::MAX as u64) as i64).single().unwrap_or_else(Local::now);
    format!("{:04}-{:02}", d.year(), d.month())
}

fn valid_month(k: &str) -> bool {
    let b = k.as_bytes();
    b.len() == 7
        && b[..4].iter().all(u8::is_ascii_digit)
        && b[4] == b'-'
        && b[5..].iter().all(u8::is_ascii_digit)
        && matches!(k[5..].parse::<u8>(), Ok(1..=12))
}

fn count(v: Option<&Value>) -> u64 {
    match v.and_then(Value::as_f64) {
        Some(f) if f.is_finite() && f > 0.0 => f.floor().min(u64::MAX as f64) as u64,
        _ => 0,
    }
}

impl Stats {
    pub fn empty(now: u64) -> Stats {
        Stats { since: now, months: BTreeMap::new() }
    }

    /// Liest eine gespeicherte oder importierte Statistik; Ungültiges wird verworfen. None, wenn es keine ist.
    pub fn from_value(raw: &Value) -> Option<Stats> {
        let months_raw = raw.as_object()?.get("months")?.as_object()?;
        let mut months = BTreeMap::new();
        for (k, v) in months_raw {
            if !valid_month(k) || !v.is_object() {
                continue;
            }
            let m = MonthStats { bytes: count(v.get("bytes")), done: count(v.get("done")), failed: count(v.get("failed")) };
            if m != MonthStats::default() {
                months.insert(k.clone(), m);
            }
        }
        let since = match count(raw.get("since")) {
            0 => now_ms(),
            s => s,
        };
        Some(Stats { since, months })
    }

    pub fn to_value(&self) -> Value {
        let months: Map<String, Value> = self.months.iter().map(|(k, m)| (k.clone(), json!(m))).collect();
        json!({ "version": 1, "since": self.since, "months": months })
    }

    fn month(&mut self, ms: u64) -> &mut MonthStats {
        self.months.entry(month_key(ms)).or_default()
    }

    pub fn add_bytes(&mut self, n: u64, ms: u64) {
        if n > 0 {
            let m = self.month(ms);
            m.bytes = m.bytes.saturating_add(n);
        }
    }

    pub fn add_job(&mut self, success: bool, ms: u64) {
        let m = self.month(ms);
        if success {
            m.done += 1;
        } else {
            m.failed += 1;
        }
    }

    /// Erste Statistik aus dem bisherigen Verlauf (Größe der Downloads als Datenmenge).
    pub fn seed_from_history(history: &[Value], now: u64) -> Stats {
        let mut s = Stats::empty(now);
        for h in history {
            let at = count(h.get("completedAt"));
            if at == 0 {
                continue;
            }
            s.add_bytes(count(h.get("sizeBytes")), at);
            s.add_job(h.get("status").and_then(Value::as_str) == Some("done"), at);
            s.since = s.since.min(at);
        }
        s
    }

    /// Übernimmt eine importierte Statistik: je Monat der größere Wert (zweimal importieren zählt nicht doppelt).
    pub fn merge(&mut self, incoming: &Stats) {
        self.since = self.since.min(incoming.since);
        for (k, v) in &incoming.months {
            let l = self.months.entry(k.clone()).or_default();
            l.bytes = l.bytes.max(v.bytes);
            l.done = l.done.max(v.done);
            l.failed = l.failed.max(v.failed);
        }
    }

    /// Ansicht für die API: Summe und Monate, neuester zuerst.
    pub fn view(&self) -> Value {
        let mut total = MonthStats::default();
        let mut months = Vec::new();
        for (k, m) in self.months.iter().rev() {
            total.bytes = total.bytes.saturating_add(m.bytes);
            total.done += m.done;
            total.failed += m.failed;
            months.push(json!({ "month": k, "bytes": m.bytes, "done": m.done, "failed": m.failed }));
        }
        json!({ "since": self.since, "total": total, "months": months })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ms(y: i32, mo: u32, d: u32) -> u64 {
        Local.with_ymd_and_hms(y, mo, d, 12, 0, 0).single().unwrap().timestamp_millis() as u64
    }

    #[test]
    fn counts_per_month_and_total() {
        let mut s = Stats::empty(ms(2026, 1, 1));
        s.add_bytes(1000, ms(2026, 11, 3));
        s.add_bytes(500, ms(2026, 11, 30));
        s.add_bytes(0, ms(2026, 11, 30));
        s.add_bytes(7, ms(2026, 12, 1));
        s.add_job(true, ms(2026, 11, 3));
        s.add_job(false, ms(2026, 12, 1));
        assert_eq!(month_key(ms(2026, 12, 1)), "2026-12");
        let v = s.view();
        assert_eq!(v["total"], json!({ "bytes": 1507, "done": 1, "failed": 1 }));
        assert_eq!(v["months"][0], json!({ "month": "2026-12", "bytes": 7, "done": 0, "failed": 1 }));
        assert_eq!(v["months"][1], json!({ "month": "2026-11", "bytes": 1500, "done": 1, "failed": 0 }));
    }

    #[test]
    fn roundtrip_and_invalid_input() {
        let mut s = Stats::empty(42);
        s.add_bytes(10, ms(2025, 3, 5));
        s.add_job(true, ms(2025, 3, 5));
        assert_eq!(Stats::from_value(&s.to_value()), Some(s));
        let raw = json!({ "since": 5, "months": { "2026-13": { "bytes": 1 }, "abc": { "bytes": 1 }, "2026-02": { "bytes": -4, "done": "x", "failed": 2.7 }, "2026-03": 9, "2026-04": {} } });
        let p = Stats::from_value(&raw).unwrap();
        assert_eq!(p.since, 5);
        assert_eq!(p.months.len(), 1);
        assert_eq!(p.months["2026-02"], MonthStats { bytes: 0, done: 0, failed: 2 });
        assert_eq!(Stats::from_value(&json!([1, 2])), None);
        assert_eq!(Stats::from_value(&json!({ "months": [] })), None);
    }

    #[test]
    fn seed_from_history_and_merge() {
        let h = vec![
            json!({ "status": "done", "sizeBytes": 300, "completedAt": ms(2026, 10, 2) }),
            json!({ "status": "failed", "sizeBytes": 50, "completedAt": ms(2026, 10, 9) }),
            json!({ "status": "done", "sizeBytes": 20, "completedAt": ms(2026, 12, 9) }),
            json!({ "status": "done", "sizeBytes": 20 }),
        ];
        let mut s = Stats::seed_from_history(&h, ms(2026, 12, 20));
        assert_eq!(s.since, ms(2026, 10, 2));
        assert_eq!(s.months["2026-10"], MonthStats { bytes: 350, done: 1, failed: 1 });
        let mut other = Stats::empty(ms(2025, 1, 1));
        other.add_bytes(1000, ms(2026, 10, 2));
        other.add_bytes(5, ms(2025, 6, 1));
        s.merge(&other);
        s.merge(&other);
        assert_eq!(s.since, ms(2025, 1, 1));
        assert_eq!(s.months["2026-10"], MonthStats { bytes: 1000, done: 1, failed: 1 });
        assert_eq!(s.months["2025-06"].bytes, 5);
        assert_eq!(s.months["2026-12"].bytes, 20);
    }
}
