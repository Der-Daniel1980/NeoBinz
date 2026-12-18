//! Nachbildung der JavaScript-Semantik, auf die sich indexer.ts verlässt:
//! `Number(v)`, `Date.parse`, `String(v)` und `Intl.Collator('de', { sensitivity: 'base', numeric: true })`.
use regex::Regex;
use serde_json::Value;
use std::cmp::Ordering;
use std::sync::LazyLock;

/// `Number(s)` für Text: leer/Leerzeichen = 0, Hex/Oktal/Binär mit Präfix, sonst Dezimalzahl; ungültig = NaN.
pub fn str_to_number(s: &str) -> f64 {
    let t = s.trim_matches(|c: char| c.is_whitespace() || c == '\u{feff}');
    if t.is_empty() {
        return 0.0;
    }
    let lower = t.to_ascii_lowercase();
    for (prefix, radix) in [("0x", 16), ("0o", 8), ("0b", 2)] {
        if let Some(rest) = lower.strip_prefix(prefix) {
            if rest.is_empty() {
                return f64::NAN;
            }
            return u128::from_str_radix(rest, radix).map(|n| n as f64).unwrap_or(f64::NAN);
        }
    }
    match t {
        "Infinity" | "+Infinity" => return f64::INFINITY,
        "-Infinity" => return f64::NEG_INFINITY,
        _ => {}
    }
    // Rust akzeptiert „inf“/„nan“, JavaScript nicht
    if t.bytes().any(|b| b.is_ascii_alphabetic() && b != b'e' && b != b'E') {
        return f64::NAN;
    }
    t.parse::<f64>().unwrap_or(f64::NAN)
}

/// `Number(v)` für JSON-Werte; `None` steht für `undefined` (→ NaN).
pub fn value_to_number(v: Option<&Value>) -> f64 {
    match v {
        None => f64::NAN,
        Some(Value::Null) => 0.0,
        Some(Value::Bool(b)) => {
            if *b {
                1.0
            } else {
                0.0
            }
        }
        Some(Value::Number(n)) => n.as_f64().unwrap_or(f64::NAN),
        Some(Value::String(s)) => str_to_number(s),
        Some(Value::Array(a)) if a.is_empty() => 0.0,
        Some(Value::Array(a)) if a.len() == 1 => value_to_number(a.first()),
        Some(_) => f64::NAN,
    }
}

/// `num()` aus indexer.ts: null/undefined/'' und Nicht-Zahlen → None.
pub fn num_value(v: Option<&Value>) -> Option<f64> {
    match v {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) if s.is_empty() => None,
        other => Some(value_to_number(other)).filter(|n| n.is_finite()),
    }
}

/// `num()` für Text (XML-Attribute).
pub fn num_str(v: Option<&str>) -> Option<f64> {
    match v {
        None | Some("") => None,
        Some(s) => Some(str_to_number(s)).filter(|n| n.is_finite()),
    }
}

/// Zahl → Ganzzahl (Nachkommastellen fallen weg, Überlauf wird begrenzt).
pub fn to_i64(n: f64) -> i64 {
    n as i64
}

/// Zahl so ausgeben wie JavaScript (`60`, nicht `60.0`).
pub fn fmt_number(n: f64) -> String {
    if n.is_nan() {
        return "NaN".into();
    }
    if n.is_infinite() {
        return if n > 0.0 { "Infinity".into() } else { "-Infinity".into() };
    }
    if n == n.trunc() && n.abs() < 1e21 {
        return format!("{}", n as i128);
    }
    format!("{n}")
}

/// `String(v)` bzw. Template-Literal-Einbettung eines JSON-Werts.
pub fn value_to_string(v: &Value) -> String {
    match v {
        Value::Null => "null".into(),
        Value::Bool(b) => b.to_string(),
        Value::Number(n) => match (n.as_i64(), n.as_u64()) {
            (Some(i), _) => i.to_string(),
            (_, Some(u)) => u.to_string(),
            _ => fmt_number(n.as_f64().unwrap_or(f64::NAN)),
        },
        Value::String(s) => s.clone(),
        Value::Array(a) => a
            .iter()
            .map(|x| if x.is_null() { String::new() } else { value_to_string(x) })
            .collect::<Vec<_>>()
            .join(","),
        Value::Object(_) => "[object Object]".into(),
    }
}

/// JavaScript-„Wahrheitswert“.
pub fn truthy(v: Option<&Value>) -> bool {
    match v {
        None | Some(Value::Null) => false,
        Some(Value::Bool(b)) => *b,
        Some(Value::Number(n)) => n.as_f64().is_some_and(|f| f != 0.0 && !f.is_nan()),
        Some(Value::String(s)) => !s.is_empty(),
        Some(_) => true,
    }
}

// ---------------------------------------------------------------- Datum

fn days_from_civil(y: i64, m: i64, d: i64) -> i64 {
    let y = if m <= 2 { y - 1 } else { y };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = y - era * 400;
    let mp = (m + 9) % 12;
    let doy = (153 * mp + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

fn days_in_month(y: i64, m: i64) -> i64 {
    match m {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        _ if (y % 4 == 0 && y % 100 != 0) || y % 400 == 0 => 29,
        _ => 28,
    }
}

#[allow(clippy::too_many_arguments)]
fn build_ms(y: i64, mo: i64, d: i64, h: i64, mi: i64, s: i64, ms: i64, offset_min: i64) -> Option<i64> {
    if !(1..=12).contains(&mo) || d < 1 || d > days_in_month(y, mo) {
        return None;
    }
    if h > 24 || mi > 59 || s > 59 || (h == 24 && (mi > 0 || s > 0 || ms > 0)) {
        return None;
    }
    let days = days_from_civil(y, mo, d);
    Some(((days * 24 + h) * 60 + mi - offset_min) * 60_000 + s * 1000 + ms)
}

static ISO: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"(?i)^([+-][0-9]{6}|[0-9]{4})(?:-([0-9]{2})(?:-([0-9]{2}))?)?(?:[T ]([0-9]{2}):([0-9]{2})(?::([0-9]{2})(?:[.,]([0-9]+))?)?)?\s*(Z|[+-][0-9]{2}(?::?[0-9]{2})?)?$",
    )
    .expect("ISO-Regex")
});

static RFC: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"(?i)^(?:[a-z]+,?\s+)?([0-9]{1,2})[\s-]+([a-z]{3,})\.?[\s-]+([0-9]{2,4})(?:\s+([0-9]{1,2}):([0-9]{2})(?::([0-9]{2}))?)?\s*(?:([+-][0-9]{4})|\(?(GMT|UTC|UT|Z|EST|EDT|CST|CDT|MST|MDT|PST|PDT)\)?)?$",
    )
    .expect("RFC-Regex")
});

fn month_of(name: &str) -> Option<i64> {
    let n = name.to_ascii_lowercase();
    let months = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
    months.iter().position(|m| n.starts_with(m)).map(|i| i as i64 + 1)
}

fn zone_offset(z: &str) -> i64 {
    match z.to_ascii_uppercase().as_str() {
        "EDT" => -240,
        "EST" | "CDT" => -300,
        "CST" | "MDT" => -360,
        "MST" | "PDT" => -420,
        "PST" => -480,
        _ => 0,
    }
}

fn parse_offset(z: &str) -> Option<i64> {
    if z.eq_ignore_ascii_case("z") {
        return Some(0);
    }
    let sign = if z.starts_with('-') { -1 } else { 1 };
    let digits: String = z[1..].chars().filter(|c| c.is_ascii_digit()).collect();
    let (h, m) = match digits.len() {
        2 => (digits.parse::<i64>().ok()?, 0),
        4 => (digits[..2].parse::<i64>().ok()?, digits[2..].parse::<i64>().ok()?),
        _ => return None,
    };
    Some(sign * (h * 60 + m))
}

/// `Date.parse` für die Formate der Indexer (ISO 8601 und RFC 2822). Ergebnis in ms seit 1970.
/// Ohne Zeitzonenangabe gilt UTC.
pub fn parse_date(s: &str) -> Option<i64> {
    let s = s.trim();
    if let Some(c) = ISO.captures(s) {
        let g = |i: usize| c.get(i).map(|m| m.as_str());
        let y = g(1)?.parse::<i64>().ok()?;
        let mo = g(2).map_or(Some(1), |v| v.parse().ok())?;
        let d = g(3).map_or(Some(1), |v| v.parse().ok())?;
        let h = g(4).map_or(Some(0), |v| v.parse().ok())?;
        let mi = g(5).map_or(Some(0), |v| v.parse().ok())?;
        let sec = g(6).map_or(Some(0), |v| v.parse().ok())?;
        let ms = g(7).map_or(Some(0), |v| {
            let t: String = v.chars().chain("000".chars()).take(3).collect();
            t.parse().ok()
        })?;
        let off = match g(8) {
            Some(z) => parse_offset(z)?,
            None => 0,
        };
        return build_ms(y, mo, d, h, mi, sec, ms, off);
    }
    if let Some(c) = RFC.captures(s) {
        let g = |i: usize| c.get(i).map(|m| m.as_str());
        let d = g(1)?.parse::<i64>().ok()?;
        let mo = month_of(g(2)?)?;
        let mut y = g(3)?.parse::<i64>().ok()?;
        if g(3)?.len() <= 2 {
            y += if y < 50 { 2000 } else { 1900 };
        }
        let h = g(4).map_or(Some(0), |v| v.parse().ok())?;
        let mi = g(5).map_or(Some(0), |v| v.parse().ok())?;
        let sec = g(6).map_or(Some(0), |v| v.parse().ok())?;
        let off = match (g(7), g(8)) {
            (Some(o), _) => parse_offset(o)?,
            (None, Some(z)) => zone_offset(z),
            _ => 0,
        };
        return build_ms(y, mo, d, h, mi, sec, 0, off);
    }
    None
}

/// `ts()` aus indexer.ts für JSON-Werte (nur Text wird als Datum gelesen).
pub fn ts_value(v: Option<&Value>) -> Option<i64> {
    match v {
        Some(Value::String(s)) if !s.is_empty() => parse_date(s),
        _ => None,
    }
}

/// `ts()` für Text.
pub fn ts_str(v: Option<&str>) -> Option<i64> {
    match v {
        Some(s) if !s.is_empty() => parse_date(s),
        _ => None,
    }
}

// ---------------------------------------------------------------- Sortierung (deutsch, Grundbuchstaben, Zahlen numerisch)

#[derive(PartialEq, Eq, PartialOrd, Ord)]
enum Elem {
    Space,
    Punct(char),
    Symbol(char),
    /// Ziffernfolge ohne führende Nullen (Länge zuerst, dann Text)
    Number(usize, String),
    Letter(char),
    Other(char),
}

fn fold_letter(c: char, out: &mut Vec<Elem>) {
    let base: &str = match c {
        'à' | 'á' | 'â' | 'ã' | 'ä' | 'å' | 'ā' | 'ă' | 'ą' | 'À' | 'Á' | 'Â' | 'Ã' | 'Ä' | 'Å' | 'Ā' | 'Ă' | 'Ą' => "a",
        'æ' | 'Æ' => "ae",
        'ç' | 'ć' | 'č' | 'Ç' | 'Ć' | 'Č' => "c",
        'ď' | 'đ' | 'Ď' | 'Đ' | 'ð' | 'Ð' => "d",
        'è' | 'é' | 'ê' | 'ë' | 'ē' | 'ė' | 'ę' | 'ě' | 'È' | 'É' | 'Ê' | 'Ë' | 'Ē' | 'Ė' | 'Ę' | 'Ě' => "e",
        'ğ' | 'Ğ' => "g",
        'ì' | 'í' | 'î' | 'ï' | 'ī' | 'į' | 'ı' | 'Ì' | 'Í' | 'Î' | 'Ï' | 'Ī' | 'Į' | 'İ' => "i",
        'ł' | 'ľ' | 'ĺ' | 'Ł' | 'Ľ' | 'Ĺ' => "l",
        'ñ' | 'ń' | 'ň' | 'Ñ' | 'Ń' | 'Ň' => "n",
        'ò' | 'ó' | 'ô' | 'õ' | 'ö' | 'ø' | 'ō' | 'ő' | 'Ò' | 'Ó' | 'Ô' | 'Õ' | 'Ö' | 'Ø' | 'Ō' | 'Ő' => "o",
        'œ' | 'Œ' => "oe",
        'ŕ' | 'ř' | 'Ŕ' | 'Ř' => "r",
        'ś' | 'š' | 'ş' | 'Ś' | 'Š' | 'Ş' => "s",
        'ß' | 'ẞ' => "ss",
        'ť' | 'ţ' | 'Ť' | 'Ţ' => "t",
        'þ' | 'Þ' => "th",
        'ù' | 'ú' | 'û' | 'ü' | 'ū' | 'ů' | 'ű' | 'ų' | 'Ù' | 'Ú' | 'Û' | 'Ü' | 'Ū' | 'Ů' | 'Ű' | 'Ų' => "u",
        'ý' | 'ÿ' | 'Ý' | 'Ÿ' => "y",
        'ź' | 'ż' | 'ž' | 'Ź' | 'Ż' | 'Ž' => "z",
        _ => {
            for l in c.to_lowercase() {
                out.push(Elem::Letter(l));
            }
            return;
        }
    };
    out.extend(base.chars().map(Elem::Letter));
}

fn elements(s: &str) -> Vec<Elem> {
    let mut out = Vec::new();
    let mut chars = s.chars().peekable();
    while let Some(c) = chars.next() {
        if c.is_ascii_digit() {
            let mut run = String::from(c);
            while let Some(&d) = chars.peek() {
                if !d.is_ascii_digit() {
                    break;
                }
                run.push(d);
                chars.next();
            }
            let trimmed = run.trim_start_matches('0');
            let t = if trimmed.is_empty() { "0" } else { trimmed };
            out.push(Elem::Number(t.len(), t.to_string()));
        } else if c.is_control() || c == '\u{feff}' || c == '\u{200b}' {
            // in ICU ignorierbar
        } else if c.is_whitespace() {
            out.push(Elem::Space);
        } else if c.is_alphabetic() {
            fold_letter(c, &mut out);
        } else if c.is_ascii_punctuation() && !"$+<=>^`|~".contains(c) {
            out.push(Elem::Punct(c));
        } else if c.is_ascii() || matches!(c, '\u{a0}'..='\u{bf}' | '\u{d7}' | '\u{f7}') {
            out.push(Elem::Symbol(c));
        } else {
            out.push(Elem::Other(c));
        }
    }
    out
}

/// Vergleich wie `Intl.Collator('de', { sensitivity: 'base', numeric: true }).compare` (Näherung):
/// Groß/klein und Akzente zählen nicht, Ziffernfolgen werden als Zahl verglichen.
pub fn collate(a: &str, b: &str) -> Ordering {
    elements(a).cmp(&elements(b))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn numbers_like_js() {
        assert_eq!(str_to_number(" 12 "), 12.0);
        assert_eq!(str_to_number(""), 0.0);
        assert!(str_to_number("abc").is_nan());
        assert!(str_to_number("inf").is_nan());
        assert_eq!(str_to_number("0x10"), 16.0);
        assert_eq!(str_to_number("1e3"), 1000.0);
        assert_eq!(num_str(Some("")), None);
        assert_eq!(num_value(Some(&Value::Null)), None);
        assert_eq!(fmt_number(60.0), "60");
        assert_eq!(fmt_number(1.5), "1.5");
    }

    #[test]
    fn dates() {
        assert_eq!(parse_date("2026-12-01T10:00:00Z"), Some(1_796_119_200_000));
        assert_eq!(parse_date("Tue, 01 Dec 2026 10:00:00 +0000"), Some(1_796_119_200_000));
        assert_eq!(parse_date("Tue, 01 Dec 2026 11:00:00 +0100"), Some(1_796_119_200_000));
        assert_eq!(parse_date("2026-12-01T11:00:00.500+01:00"), Some(1_796_119_200_500));
        assert_eq!(parse_date("1970-01-01"), Some(0));
        assert_eq!(parse_date("kein Datum"), None);
        assert_eq!(parse_date("2026-02-30"), None);
    }

    #[test]
    fn collation() {
        assert_eq!(collate("a", "B"), Ordering::Less);
        assert_eq!(collate("Äpfel", "apfel"), Ordering::Equal);
        assert_eq!(collate("Teil 2", "Teil 10"), Ordering::Less);
        assert_eq!(collate("straße", "STRASSE"), Ordering::Equal);
        assert_eq!(collate("a-b", "ab"), Ordering::Less);
    }
}
