//! `nzblnk:?h=…&t=…&p=…&g=…&d=…` auswerten.
use crate::SearchError;
use crate::html::unescape;
use chrono::{Local, NaiveDate, TimeZone};

/// Datum des Uploads.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LinkDate {
    /// nur ein Tag (`TT.MM.JJJJ`): Beginn des Tages in Ortszeit, Unix-Sekunden
    Day(i64),
    /// genauer Zeitpunkt, Unix-Sekunden
    Time(i64),
}

/// Ein ausgewerteter Link.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NzbLink {
    /// Suchtext (Betreff)
    pub header: String,
    /// Anzeigename; ohne Angabe der Suchtext
    pub title: String,
    pub password: Option<String>,
    pub groups: Vec<String>,
    pub date: Option<LinkDate>,
}

impl NzbLink {
    /// Enthält der Link alles für die Direktsuche (Gruppe und Datum)?
    pub fn searchable(&self) -> bool {
        !self.groups.is_empty() && self.date.is_some()
    }
}

fn parse_date(d: &str) -> Option<LinkDate> {
    let b = d.as_bytes();
    if b.len() == 10 && b.iter().all(u8::is_ascii_digit) && b[0] != b'0' {
        return d.parse().ok().map(LinkDate::Time);
    }
    if b.len() != 10 || b[2] != b'.' || b[5] != b'.' {
        return None;
    }
    let day = NaiveDate::parse_from_str(d, "%d.%m.%Y").ok()?.and_hms_opt(0, 0, 0)?;
    let ts = Local.from_local_datetime(&day).earliest().map(|t| t.timestamp()).unwrap_or_else(|| day.and_utc().timestamp());
    (ts > 0).then_some(LinkDate::Day(ts))
}

/// Wertet einen `nzblnk:`-Link aus (auch `nzblnk://?…`).
pub fn parse_link(link: &str) -> Result<NzbLink, SearchError> {
    let link = link.trim().trim_matches('"');
    if !link.get(..7).is_some_and(|p| p.eq_ignore_ascii_case("nzblnk:")) {
        return Err(SearchError::new("Kein NZB-Link (er muss mit „nzblnk:“ beginnen)"));
    }
    let query = link.split_once('?').map(|(_, q)| q).unwrap_or("");
    let query = query.split('#').next().unwrap_or("");
    let (mut header, mut title, mut password, mut date) = (String::new(), String::new(), String::new(), String::new());
    let mut groups: Vec<String> = vec![];
    for (k, v) in url::form_urlencoded::parse(query.as_bytes()) {
        let v = v.trim();
        let slot = match k.as_ref() {
            "h" => &mut header,
            "t" => &mut title,
            "p" => &mut password,
            "d" => &mut date,
            "g" => {
                for g in v.split([',', ';', ' ']).map(str::trim).filter(|g| !g.is_empty()) {
                    let g = match g.strip_prefix("a.b.") {
                        Some(rest) => format!("alt.binaries.{rest}"),
                        None => g.to_string(),
                    };
                    // Gruppennamen gehen in ein NNTP-Kommando: nur druckbares ASCII ohne Leerzeichen
                    if g.bytes().all(|b| b.is_ascii_graphic()) && !groups.contains(&g) {
                        groups.push(g);
                    }
                }
                continue;
            }
            _ => continue,
        };
        // wie im Original zählt das erste Vorkommen
        if slot.is_empty() {
            *slot = v.to_string();
        }
    }
    if header.is_empty() {
        return Err(SearchError::new("Der NZB-Link ist unvollständig: Der Suchtext („h“) fehlt"));
    }
    let title = unescape(if title.is_empty() { &header } else { &title });
    Ok(NzbLink { date: parse_date(&date), header, title, password: (!password.is_empty()).then_some(password), groups })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn full_link() {
        let l = parse_link("nzblnk:?t=Mein%20Film+%26amp%3B+mehr&h=abc123&p=ge%2Bheim&g=a.b.test&g=alt.binaries.x%2C+a.b.y&d=1700000000").unwrap();
        assert_eq!(l.header, "abc123");
        assert_eq!(l.title, "Mein Film & mehr");
        assert_eq!(l.password.as_deref(), Some("ge+heim"));
        assert_eq!(l.groups, ["alt.binaries.test", "alt.binaries.x", "alt.binaries.y"]);
        assert_eq!(l.date, Some(LinkDate::Time(1_700_000_000)));
    }

    #[test]
    fn minimal_and_variants() {
        let l = parse_link(" NZBLNK://?h=%20nur+header%20 ").unwrap();
        assert_eq!((l.header.as_str(), l.title.as_str()), ("nur header", "nur header"));
        assert_eq!((l.password, l.groups.len(), l.date), (None, 0, None));
    }

    #[test]
    fn dates() {
        let day = |s: &str| parse_link(&format!("nzblnk:?h=x&d={s}")).unwrap().date;
        let Some(LinkDate::Day(ts)) = day("16.01.2025") else { panic!() };
        let local = Local.timestamp_opt(ts, 0).unwrap();
        assert_eq!(local.format("%d.%m.%Y %H:%M").to_string(), "16.01.2025 00:00");
        for bad in ["31.02.2025", "2025-01-16", "123", "0123456789", "ä1.01.2025", "01.01.1969"] {
            assert_eq!(day(bad), None, "{bad}");
        }
    }

    #[test]
    fn rejects() {
        for bad in ["", "http://x/?h=a", "nzblnk:", "nzblnk:?t=x", "nzblnk:?h=%20", "nzblnö:?h=1"] {
            assert!(parse_link(bad).is_err(), "{bad}");
        }
        // Zeilenumbrüche in Gruppen dürfen kein zweites Kommando ergeben
        assert!(parse_link("nzblnk:?h=a&g=x%0D%0AQUIT").unwrap().groups.is_empty());
    }
}
