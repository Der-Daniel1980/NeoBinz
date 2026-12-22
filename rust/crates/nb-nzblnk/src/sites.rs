//! Öffentliche NZB-Suchseiten: NZBIndex, NZBKing und Binsearch.
use crate::SearchError;
use nb_core::NzbDocument;
use regex::Regex;
use serde_json::Value;
use std::sync::LazyLock;

/// Größte angenommene Antwort (Suchseite oder NZB)
const MAX_BODY: usize = 200 * 1024 * 1024;

/// Art der Trefferliste einer Suchseite.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Kind {
    NzbIndex,
    NzbKing,
    Binsearch,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Site {
    pub kind: Kind,
    pub name: String,
    /// Adresse ohne Schrägstrich am Ende (in Tests ein Mock-Server)
    pub base: String,
}

/// Alle Suchseiten in Suchreihenfolge: Kennung in den Einstellungen, Art, Name, Adresse.
pub const SITES: [(&str, Kind, &str, &str); 3] = [
    ("nzbindex", Kind::NzbIndex, "NZBIndex", "https://nzbindex.com"),
    ("nzbking", Kind::NzbKing, "NZBKing", "https://nzbking.com"),
    ("binsearch", Kind::Binsearch, "Binsearch", "https://binsearch.info"),
];

static KING_HIT: LazyLock<Regex> = LazyLock::new(|| Regex::new(r#"href="/nzb:([^"/]+)/""#).expect("Regex"));
static BIN_HIT: LazyLock<Regex> = LazyLock::new(|| Regex::new(r#"href="/details/([^"/?]+)""#).expect("Regex"));
/// NZBKing findet Betreffe mit Trennzeichen nur, wenn diese durch Leerzeichen ersetzt sind
static KING_CLEAN: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"([. _]-[. _]|\.|_)+").expect("Regex"));

fn enc(s: &str) -> String {
    url::form_urlencoded::byte_serialize(s.as_bytes()).collect()
}

fn search_url(site: &Site, header: &str) -> String {
    let b = &site.base;
    match site.kind {
        Kind::NzbIndex => format!("{b}/api/search?q={}", enc(header)),
        Kind::NzbKing => format!("{b}/?q={}", enc(&KING_CLEAN.replace_all(header, " "))),
        Kind::Binsearch => format!("{b}/search?q={}", enc(header)),
    }
}

fn download_url(site: &Site, id: &str) -> String {
    let (b, id) = (&site.base, enc(id));
    match site.kind {
        Kind::NzbIndex => format!("{b}/api/download/{id}.nzb"),
        Kind::NzbKing => format!("{b}/nzb:{id}/"),
        Kind::Binsearch => format!("{b}/nzb?{id}=on"),
    }
}

/// Kennung des ersten Treffers.
fn first_hit(kind: Kind, body: &str) -> Result<Option<String>, SearchError> {
    let html = |re: &Regex| re.captures(body).and_then(|c| c.get(1)).map(|m| m.as_str().to_string());
    match kind {
        Kind::NzbKing => Ok(html(&KING_HIT)),
        Kind::Binsearch => Ok(html(&BIN_HIT)),
        Kind::NzbIndex => {
            let v: Value = serde_json::from_str(body).map_err(|_| SearchError::new("unerwartete Antwort der Suchseite"))?;
            Ok(match v.pointer("/data/content/0/id") {
                Some(Value::String(s)) if !s.is_empty() => Some(s.clone()),
                Some(Value::Number(n)) => Some(n.to_string()),
                _ => None,
            })
        }
    }
}

async fn load(http: &reqwest::Client, url: &str) -> Result<String, SearchError> {
    let err = |e: reqwest::Error| {
        SearchError::new(if e.is_timeout() {
            "keine Antwort (Zeitüberschreitung)".to_string()
        } else if e.is_connect() {
            "nicht erreichbar".to_string()
        } else {
            format!("Übertragungsfehler: {}", e.without_url())
        })
    };
    let mut r = http.get(url).send().await.map_err(err)?;
    if r.status().as_u16() != 200 {
        return Err(SearchError::new(format!("antwortet mit HTTP {}", r.status().as_u16())));
    }
    let mut body: Vec<u8> = vec![];
    while let Some(c) = r.chunk().await.map_err(err)? {
        if body.len() + c.len() > MAX_BODY {
            return Err(SearchError::new("Antwort zu groß"));
        }
        body.extend_from_slice(&c);
    }
    Ok(String::from_utf8_lossy(&body).into_owned())
}

/// Sucht `header` auf einer Seite und lädt die NZB des ersten Treffers. `None` = nichts gefunden.
pub async fn search_site(http: &reqwest::Client, site: &Site, header: &str) -> Result<Option<NzbDocument>, SearchError> {
    let page = load(http, &search_url(site, header)).await?;
    let Some(id) = first_hit(site.kind, &page)? else { return Ok(None) };
    let xml = load(http, &download_url(site, &id)).await?;
    let doc = nb_nzb::parse_nzb(&xml).map_err(|e| SearchError::new(e.to_string()))?;
    if doc.files.is_empty() {
        return Err(SearchError::new("die gelieferte NZB ist leer"));
    }
    Ok(Some(doc))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn site(i: usize) -> Site {
        let (_, kind, name, base) = SITES[i];
        Site { kind, name: name.into(), base: base.into() }
    }

    #[test]
    fn urls() {
        assert_eq!(search_url(&site(0), "a b&c.d"), "https://nzbindex.com/api/search?q=a+b%26c.d");
        assert_eq!(search_url(&site(1), "a.b_-_c - d_e"), "https://nzbking.com/?q=a+b+c+d+e");
        assert_eq!(search_url(&site(2), "ü"), "https://binsearch.info/search?q=%C3%BC");
        assert_eq!(download_url(&site(0), "12"), "https://nzbindex.com/api/download/12.nzb");
        assert_eq!(download_url(&site(1), "ab"), "https://nzbking.com/nzb:ab/");
        assert_eq!(download_url(&site(2), "x=1&y"), "https://binsearch.info/nzb?x%3D1%26y=on");
    }

    #[test]
    fn hits() {
        let hit = |k, b: &str| first_hit(k, b).unwrap();
        assert_eq!(hit(Kind::NzbIndex, r#"{"data":{"content":[{"id":123},{"id":4}]}}"#).as_deref(), Some("123"));
        assert_eq!(hit(Kind::NzbIndex, r#"{"data":{"content":[{"id":"a-b"}]}}"#).as_deref(), Some("a-b"));
        assert_eq!(hit(Kind::NzbIndex, r#"{"data":{"content":[]}}"#), None);
        assert_eq!(hit(Kind::NzbIndex, "[]"), None);
        assert!(first_hit(Kind::NzbIndex, "<html>").is_err());
        assert_eq!(hit(Kind::NzbKing, r#"<a href="/nzb:ff01/">x</a><a href="/nzb:ff02/">"#).as_deref(), Some("ff01"));
        assert_eq!(hit(Kind::Binsearch, r#"<a href="/details/zz9">"#).as_deref(), Some("zz9"));
        assert_eq!(hit(Kind::Binsearch, "nichts"), None);
    }
}
