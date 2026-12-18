//! Indexer-Suche: Treasure-Maps (REST-API v1) und allgemeine Newznab-Indexer (wie bei Radarr/Sonarr).
//! Der API-Schlüssel verlässt NeoBinz nur in Richtung des eingetragenen Indexers und erscheint
//! nie in Fehlermeldungen.
mod http;
pub mod js;
mod xml;

use futures_util::future::join_all;
use nb_core::IndexerConfig;
use percent_encoding::{utf8_percent_encode, AsciiSet, NON_ALPHANUMERIC};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::cmp::Reverse;
use std::collections::HashMap;
use std::sync::{LazyLock, Mutex};
use std::time::{Duration, Instant};

pub use http::same_origin;
pub use xml::decode_entities;

/// Ein Suchtreffer. Das JSON (camelCase) geht so an die Oberfläche.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchItem {
    pub indexer_id: String,
    pub indexer: String,
    pub guid: String,
    pub title: String,
    pub size_bytes: i64,
    pub category: Option<String>,
    pub category_id: Option<i64>,
    /// ms seit 1970
    pub posted_at: Option<i64>,
    pub grabs: Option<i64>,
    pub files: Option<i64>,
    pub comments: Option<i64>,
    /// 0 = keins, 1 = evtl., 2 = ja
    pub password: Option<u8>,
    pub details_url: Option<String>,
    /// nur Newznab (enthält dort meist den Schlüssel – wird nie an die Oberfläche gegeben)
    pub download_url: Option<String>,
}

/// Suchanfrage.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct SearchQuery {
    pub q: String,
    /// Kategorie-IDs, kommagetrennt
    pub cat: Option<String>,
    pub limit: Option<u32>,
    pub offset: Option<u32>,
    pub sort: Option<String>,
    pub maxage: Option<u32>,
}

impl SearchQuery {
    /// Anfrage nur mit Suchtext.
    pub fn new(q: impl Into<String>) -> Self {
        Self { q: q.into(), ..Default::default() }
    }
}

/// Fehler eines einzelnen Indexers innerhalb einer Suche.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchError {
    pub indexer_id: String,
    pub indexer: String,
    pub message: String,
}

/// Zusammengeführtes Suchergebnis.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchResult {
    pub items: Vec<SearchItem>,
    pub total: i64,
    pub errors: Vec<SearchError>,
}

/// Treffer eines einzelnen Indexers.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchPage {
    pub items: Vec<SearchItem>,
    pub total: i64,
}

/// Unterkategorie.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Subcategory {
    pub id: i64,
    pub name: String,
}

/// Kategorie mit Unterkategorien.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Category {
    pub id: i64,
    pub name: String,
    pub subcategories: Vec<Subcategory>,
}

/// Ergebnis von [`test_indexer`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TestResult {
    pub ok: bool,
    pub message: String,
}

/// Fehler bei Indexer-Anfragen. `status` ist der HTTP-Status (0 = unbekannt/kein HTTP).
#[derive(Debug, Clone, PartialEq, thiserror::Error)]
#[error("{message}")]
pub struct IndexerError {
    pub message: String,
    pub status: u16,
    pub retry_after: Option<f64>,
}

/// Fehlertyp dieses Crates.
pub type Error = IndexerError;

impl IndexerError {
    /// Fehler ohne HTTP-Status.
    pub fn new(message: impl Into<String>) -> Self {
        Self { message: message.into(), status: 0, retry_after: None }
    }
    /// Fehler mit HTTP-Status.
    pub fn with_status(message: impl Into<String>, status: u16) -> Self {
        Self { message: message.into(), status, retry_after: None }
    }
}

const SORTS: [&str; 9] =
    ["posted_desc", "posted_asc", "size_desc", "size_asc", "name_asc", "name_desc", "cat_asc", "stats_desc", "files_desc"];

/// wie `encodeURIComponent`
const URI_COMPONENT: &AsciiSet =
    &NON_ALPHANUMERIC.remove(b'-').remove(b'_').remove(b'.').remove(b'!').remove(b'~').remove(b'*').remove(b'\'').remove(b'(').remove(b')');

// ---------------------------------------------------------------- Hilfen

fn trim_slash(u: &str) -> &str {
    u.trim().trim_end_matches('/')
}

fn ends_with_ci(s: &str, suffix: &str) -> bool {
    s.len() >= suffix.len()
        && s.is_char_boundary(s.len() - suffix.len())
        && s[s.len() - suffix.len()..].eq_ignore_ascii_case(suffix)
}

/// Basis-URL der Treasure-Maps-REST-API, egal ob „https://treasure-maps.com“ oder „…/api/v1“ eingetragen ist.
pub fn tm_base(url: &str) -> String {
    let u = trim_slash(if url.is_empty() { "https://treasure-maps.com" } else { url });
    // „/api/v<Ziffern>“ am Ende
    if let Some(pos) = u.to_ascii_lowercase().rfind("/api/v") {
        let tail = &u[pos + 6..];
        if !tail.is_empty() && tail.bytes().all(|b| b.is_ascii_digit()) {
            return u.to_string();
        }
    }
    let stripped = if ends_with_ci(u, "/api") { &u[..u.len() - 4] } else { u };
    format!("{stripped}/api/v1")
}

/// Newznab-Endpunkt: „https://indexer.example“ → „https://indexer.example/api“.
pub fn nz_base(url: &str) -> String {
    let u = trim_slash(url);
    if ends_with_ci(u, "/api") { u.to_string() } else { format!("{u}/api") }
}

/// Fehlermeldungen ohne API-Schlüssel (falls ein Server ihn in die Meldung schreibt), höchstens 300 Zeichen.
pub fn scrub(msg: &str, key: &str) -> String {
    let m = if key.chars().count() >= 4 { msg.replace(key, "***") } else { msg.to_string() };
    m.chars().take(300).collect()
}

fn query_string(pairs: &[(&str, String)]) -> String {
    let mut s = url::form_urlencoded::Serializer::new(String::new());
    for (k, v) in pairs {
        s.append_pair(k, v);
    }
    s.finish()
}

fn tm_error(res: &http::Resp, key: &str) -> IndexerError {
    let mut msg = String::new();
    let mut retry: Option<f64> = None;
    if let Some(j) = res.json() {
        let e = j.get("error");
        if let Some(m) = e.and_then(|e| e.get("message")).filter(|m| !m.is_null()) {
            msg = js::value_to_string(m);
        }
        retry = e.and_then(|e| e.get("retry_after")).and_then(Value::as_f64).filter(|n| n.is_finite());
    }
    if retry.is_none() {
        let h = res.header("retry-after").map_or(0.0, js::str_to_number);
        if h.is_finite() && h > 0.0 {
            retry = Some(h);
        }
    }
    match res.status {
        401 => IndexerError::with_status("API-Schlüssel ungültig oder fehlt", 401),
        429 => {
            let r = retry.filter(|&r| r != 0.0).map(|r| format!(" – erneut in {} s", js::fmt_number(r))).unwrap_or_default();
            let m = if msg.is_empty() { String::new() } else { format!(" ({})", scrub(&msg, key)) };
            IndexerError { message: format!("Abfragelimit erreicht{r}{m}"), status: 429, retry_after: retry }
        }
        s => {
            let m = if msg.is_empty() { String::new() } else { format!(": {}", scrub(&msg, key)) };
            IndexerError::with_status(format!("Indexer-Fehler {s}{m}"), s)
        }
    }
}

fn password_of(n: Option<f64>) -> Option<u8> {
    match n {
        Some(0.0) => Some(0),
        Some(1.0) => Some(1),
        Some(2.0) => Some(2),
        _ => None,
    }
}

fn ix_name(ix: &IndexerConfig, fallback: &str) -> String {
    if ix.name.is_empty() { fallback.to_string() } else { ix.name.clone() }
}

// ---------------------------------------------------------------- Treasure-Maps

/// Wandelt einen Treffer der Treasure-Maps-API um; ohne guid/title → None.
pub fn map_tm_item(ix: &IndexerConfig, r: &Value) -> Option<SearchItem> {
    let guid = r.get("guid").and_then(Value::as_str).filter(|g| !g.is_empty())?;
    let title = r.get("title").and_then(Value::as_str)?;
    let cat = r.get("category");
    Some(SearchItem {
        indexer_id: ix.id.clone(),
        indexer: ix_name(ix, "Treasure-Maps"),
        guid: guid.to_string(),
        title: title.to_string(),
        size_bytes: js::num_value(r.get("size")).map_or(0, js::to_i64),
        category: cat.and_then(|c| c.get("name")).and_then(Value::as_str).map(str::to_string),
        category_id: js::num_value(cat.and_then(|c| c.get("id"))).map(js::to_i64),
        posted_at: js::ts_value(r.get("posted_at")).or_else(|| js::ts_value(r.get("usenet_at"))),
        grabs: js::num_value(r.get("grabs")).map(js::to_i64),
        files: js::num_value(r.get("files")).map(js::to_i64),
        comments: js::num_value(r.get("comments")).map(js::to_i64),
        password: password_of(js::num_value(r.get("password"))),
        details_url: r.get("links").and_then(|l| l.get("details")).and_then(Value::as_str).map(str::to_string),
        download_url: None,
    })
}

async fn tm_search(ix: &IndexerConfig, q: &SearchQuery) -> Result<SearchPage, IndexerError> {
    let mut p: Vec<(&str, String)> = vec![("q", q.q.clone())];
    if let Some(c) = q.cat.as_deref().filter(|c| !c.is_empty()) {
        p.push(("cat", c.to_string()));
    }
    p.push(("limit", q.limit.unwrap_or(100).to_string()));
    if let Some(o) = q.offset.filter(|&o| o != 0) {
        p.push(("offset", o.to_string()));
    }
    if let Some(s) = q.sort.as_deref().filter(|s| SORTS.contains(s)) {
        p.push(("sort", s.to_string()));
    }
    if let Some(m) = q.maxage.filter(|&m| m != 0) {
        p.push(("maxage", m.to_string()));
    }
    let base = tm_base(&ix.url);
    let res = http::keyed_request(&format!("{base}/search?{}", query_string(&p)), &base, &ix.api_key, "application/json").await?;
    if !res.ok() {
        return Err(tm_error(&res, &ix.api_key));
    }
    let j = res.json().ok_or_else(|| IndexerError::new("Antwort des Indexers ist kein JSON"))?;
    let items: Vec<SearchItem> = match j.get("items") {
        Some(Value::Array(a)) => a.iter().filter_map(|r| map_tm_item(ix, r)).collect(),
        _ => vec![],
    };
    let total = js::num_value(j.get("pagination").and_then(|p| p.get("total"))).map_or(items.len() as i64, js::to_i64);
    Ok(SearchPage { items, total })
}

/// NZB über /releases/{guid}/download holen. Der Schlüssel geht nur an den Indexer selbst.
async fn tm_nzb(ix: &IndexerConfig, guid: &str) -> Result<String, IndexerError> {
    let base = tm_base(&ix.url);
    let url = format!("{base}/releases/{}/download", utf8_percent_encode(guid, URI_COMPONENT));
    let res = http::keyed_request(&url, &base, &ix.api_key, "application/x-nzb, application/xml, */*").await?;
    if !res.ok() {
        return Err(tm_error(&res, &ix.api_key));
    }
    check_nzb(&res.text())
}

async fn tm_test(ix: &IndexerConfig) -> Result<TestResult, IndexerError> {
    let base = tm_base(&ix.url);
    let res = http::keyed_request(&format!("{base}/user"), &base, &ix.api_key, "application/json").await?;
    if !res.ok() {
        return Err(tm_error(&res, &ix.api_key));
    }
    let j = res.json().unwrap_or(Value::Null);
    let u = j.get("user");
    let l = j.get("limits");
    let lim = |k: &str| l.and_then(|l| l.get(k));
    let username = u.and_then(|u| u.get("username"));
    let mut parts = vec![if js::truthy(username) {
        format!("angemeldet als {}", js::value_to_string(username.unwrap_or(&Value::Null)))
    } else {
        "Schlüssel gültig".to_string()
    }];
    let cur = |k: &str| lim(k).filter(|v| !v.is_null()).map_or("0".to_string(), js::value_to_string);
    if js::num_value(lim("api_max")).is_some_and(|n| n != 0.0) {
        parts.push(format!("API {}/{} heute", cur("api_current"), js::value_to_string(lim("api_max").unwrap_or(&Value::Null))));
    }
    if js::num_value(lim("download_max")).is_some_and(|n| n != 0.0) {
        parts.push(format!(
            "Downloads {}/{} heute",
            cur("download_current"),
            js::value_to_string(lim("download_max").unwrap_or(&Value::Null))
        ));
    }
    Ok(TestResult { ok: true, message: parts.join(" · ") })
}

fn name_or_id(name: Option<&Value>, id: Option<&Value>) -> String {
    match (name, id) {
        (Some(n), _) if !n.is_null() => js::value_to_string(n),
        (_, Some(i)) if !i.is_null() => js::value_to_string(i),
        (_, Some(_)) => "null".into(),
        _ => "undefined".into(),
    }
}

async fn tm_caps(ix: &IndexerConfig) -> Result<Vec<Category>, IndexerError> {
    let res = http::request(&format!("{}/caps", tm_base(&ix.url)), &[("Accept", "application/json")], true).await?;
    if !res.ok() {
        return Err(tm_error(&res, &ix.api_key));
    }
    let j = res.json().ok_or_else(|| IndexerError::new("Antwort des Indexers ist kein JSON"))?;
    let Some(Value::Array(cats)) = j.get("categories") else { return Ok(vec![]) };
    Ok(cats
        .iter()
        .filter_map(|c| {
            let id = js::value_to_number(c.get("id"));
            if !id.is_finite() {
                return None;
            }
            let subcategories = match c.get("subcategories") {
                Some(Value::Array(s)) => s
                    .iter()
                    .filter_map(|s| {
                        let sid = js::value_to_number(s.get("id"));
                        sid.is_finite().then(|| Subcategory { id: js::to_i64(sid), name: name_or_id(s.get("name"), s.get("id")) })
                    })
                    .collect(),
                _ => vec![],
            };
            Some(Category { id: js::to_i64(id), name: name_or_id(c.get("name"), c.get("id")), subcategories })
        })
        .collect())
}

// ---------------------------------------------------------------- Newznab (XML)

/// Entfernt alles bis einschließlich des letzten „/details/“ (ohne Rücksicht auf Groß/klein) und ab „?“/„#“.
fn guid_from(raw: &str) -> String {
    let lower = raw.to_ascii_lowercase();
    let mut g = match lower.rfind("/details/") {
        Some(i) if !raw[..i].contains(['\n', '\r']) => &raw[i + 9..],
        _ => raw,
    };
    if let Some(i) = g.find(['?', '#'])
        && !g[i..].contains(['\n', '\r'])
    {
        g = &g[..i];
    }
    if g.is_empty() { raw.to_string() } else { g.to_string() }
}

/// Liest eine Newznab-Antwort (RSS mit newznab:attr). Fehlerelemente werden zu [`IndexerError`].
pub fn parse_newznab(ix: &IndexerConfig, xml_text: &str) -> Result<SearchPage, IndexerError> {
    let feed = xml::read_feed(xml_text);
    if let (Some(err), false) = (&feed.error, feed.has_item) {
        let code = err.attr("code");
        let desc = err.attr("description").unwrap_or("Fehler");
        if matches!(code, Some("100" | "101" | "102")) {
            return Err(IndexerError::with_status("API-Schlüssel ungültig", if code == Some("100") { 401 } else { 0 }));
        }
        let msg = format!("Indexer-Fehler {}: {}", code.unwrap_or(""), scrub(desc, &ix.api_key));
        return Err(IndexerError::new(msg.trim()));
    }
    let mut items = Vec::new();
    for it in &feed.items {
        let mut attrs: HashMap<String, String> = HashMap::new();
        for a in &it.nz_attrs {
            if let (Some(n), Some(v)) = (a.attr("name"), a.attr("value"))
                && !n.is_empty()
            {
                attrs.entry(n.to_lowercase()).or_insert_with(|| v.to_string());
            }
        }
        let enc = it.enclosure.as_ref();
        let enc_attr = |k: &str| enc.and_then(|e| e.attr(k));
        let title = it.tag("title");
        let link = match it.tag("link") {
            Some(l) if !l.is_empty() => Some(l.to_string()),
            _ => enc_attr("url").map(str::to_string),
        };
        let guid_raw = it.tag("guid").map(str::to_string).or_else(|| link.clone()).or_else(|| title.map(str::to_string));
        let (Some(title), Some(guid_raw)) = (title.filter(|t| !t.is_empty()), guid_raw.filter(|g| !g.is_empty())) else {
            continue;
        };
        let a = |k: &str| attrs.get(k).map(String::as_str);
        items.push(SearchItem {
            indexer_id: ix.id.clone(),
            indexer: ix_name(ix, "Newznab"),
            guid: guid_from(&guid_raw),
            title: title.to_string(),
            size_bytes: js::num_str(a("size"))
                .or_else(|| js::num_str(enc_attr("length")))
                .or_else(|| js::num_str(it.tag("size")))
                .map_or(0, js::to_i64),
            category: it.tag("category").map(str::to_string),
            category_id: js::num_str(Some(a("category").unwrap_or("").split(',').next().unwrap_or(""))).map(js::to_i64),
            posted_at: js::ts_str(a("usenetdate")).or_else(|| js::ts_str(it.tag("pubdate"))),
            grabs: js::num_str(a("grabs")).map(js::to_i64),
            files: js::num_str(a("files")).map(js::to_i64),
            comments: js::num_str(a("comments")).map(js::to_i64),
            password: password_of(js::num_str(a("password"))),
            details_url: it.tag("comments").map(|c| c.strip_suffix("#comments").unwrap_or(c).to_string()),
            download_url: link,
        });
    }
    let total = js::num_str(feed.response.as_ref().and_then(|r| r.attr("total"))).map_or(items.len() as i64, js::to_i64);
    Ok(SearchPage { items, total })
}

async fn nz_search(ix: &IndexerConfig, q: &SearchQuery) -> Result<SearchPage, IndexerError> {
    let mut p: Vec<(&str, String)> = vec![
        ("t", "search".into()),
        ("q", q.q.clone()),
        ("apikey", ix.api_key.clone()),
        ("extended", "1".into()),
        ("limit", q.limit.unwrap_or(100).to_string()),
    ];
    if let Some(c) = q.cat.as_deref().filter(|c| !c.is_empty()) {
        p.push(("cat", c.to_string()));
    }
    if let Some(o) = q.offset.filter(|&o| o != 0) {
        p.push(("offset", o.to_string()));
    }
    if let Some(m) = q.maxage.filter(|&m| m != 0) {
        p.push(("maxage", m.to_string()));
    }
    let res = http::request(
        &format!("{}?{}", nz_base(&ix.url), query_string(&p)),
        &[("Accept", "application/rss+xml, application/xml")],
        true,
    )
    .await?;
    if !res.ok() {
        let msg = match res.status {
            401 | 403 => "API-Schlüssel ungültig".to_string(),
            429 => "Abfragelimit erreicht".to_string(),
            s => format!("Indexer-Fehler {s}"),
        };
        return Err(IndexerError::with_status(msg, res.status));
    }
    parse_newznab(ix, &res.text())
}

async fn nz_nzb(ix: &IndexerConfig, guid: &str, link: Option<&str>) -> Result<String, IndexerError> {
    let base = nz_base(&ix.url);
    let url = match link {
        Some(l) if !l.is_empty() && same_origin(l, &base) => l.to_string(),
        _ => format!("{base}?{}", query_string(&[("t", "get".into()), ("id", guid.to_string()), ("apikey", ix.api_key.clone())])),
    };
    let res = http::request(&url, &[("Accept", "application/x-nzb, application/xml, */*")], true).await?;
    if !res.ok() {
        let msg = if res.status == 429 {
            "Download-Limit erreicht".to_string()
        } else {
            format!("NZB-Download fehlgeschlagen ({})", res.status)
        };
        return Err(IndexerError::with_status(msg, res.status));
    }
    check_nzb(&res.text())
}

async fn nz_caps(ix: &IndexerConfig) -> Result<Vec<Category>, IndexerError> {
    let url = format!("{}?{}", nz_base(&ix.url), query_string(&[("t", "caps".into()), ("apikey", ix.api_key.clone())]));
    let res = http::request(&url, &[], true).await?;
    if !res.ok() {
        return Err(IndexerError::with_status(format!("Indexer-Fehler {}", res.status), res.status));
    }
    let mut out = Vec::new();
    for c in xml::read_caps(&res.text()) {
        let Some(id) = js::num_str(c.elem.attr("id")) else { continue };
        let subcategories = c
            .subcats
            .iter()
            .filter_map(|s| {
                let sid = s.attr("id").map_or(0.0, js::str_to_number);
                sid.is_finite().then(|| Subcategory { id: js::to_i64(sid), name: s.attr("name").unwrap_or("").to_string() })
            })
            .collect();
        let id = js::to_i64(id);
        out.push(Category { id, name: c.elem.attr("name").map_or_else(|| id.to_string(), str::to_string), subcategories });
    }
    Ok(out)
}

async fn nz_test(ix: &IndexerConfig) -> Result<TestResult, IndexerError> {
    let r = nz_search(ix, &SearchQuery { q: "test".into(), limit: Some(1), ..Default::default() }).await?;
    Ok(TestResult { ok: true, message: format!("Schlüssel gültig ({} Treffer für „test“)", r.total) })
}

// ---------------------------------------------------------------- Öffentliche Funktionen

fn has_nzb_tag(head: &str) -> bool {
    let b = head.as_bytes();
    let mut i = 0;
    while i + 4 <= b.len() {
        if b[i] == b'<' && b[i + 1..i + 4].eq_ignore_ascii_case(b"nzb") {
            let next = b.get(i + 4);
            if next.is_none_or(|c| !(c.is_ascii_alphanumeric() || *c == b'_')) {
                return true;
            }
        }
        i += 1;
    }
    false
}

/// Prüft, ob der Text eine NZB-Datei ist (`<nzb` in den ersten 4096 Zeichen); sonst Fehler mit der Meldung des Servers.
pub fn check_nzb(text: &str) -> Result<String, IndexerError> {
    let head_end = text.char_indices().nth(4096).map_or(text.len(), |(i, _)| i);
    if has_nzb_tag(&text[..head_end]) {
        return Ok(text.to_string());
    }
    let why = serde_json::from_str::<Value>(text)
        .ok()
        .and_then(|j| j.get("error").and_then(|e| e.get("message")).cloned())
        .filter(|m| js::truthy(Some(m)))
        .map(|m| js::value_to_string(&m))
        .unwrap_or_default();
    Err(IndexerError::new(if why.is_empty() {
        "Keine NZB-Datei erhalten".to_string()
    } else {
        format!("Keine NZB-Datei erhalten: {why}")
    }))
}

/// Ordnet zusammengeführte Treffer nach der gewählten Sortierung (unbekannt = `posted_desc`); stabil.
pub fn sort_items(items: &mut [SearchItem], sort: &str) {
    let z = |v: Option<i64>| v.unwrap_or(0);
    match sort {
        "posted_asc" => items.sort_by_key(|a| z(a.posted_at)),
        "size_desc" => items.sort_by_key(|a| Reverse(a.size_bytes)),
        "size_asc" => items.sort_by_key(|a| a.size_bytes),
        "name_asc" => items.sort_by(|a, b| js::collate(&a.title, &b.title)),
        "name_desc" => items.sort_by(|a, b| js::collate(&b.title, &a.title)),
        "stats_desc" => items.sort_by_key(|a| Reverse(z(a.grabs))),
        "files_desc" => items.sort_by_key(|a| Reverse(z(a.files))),
        "cat_asc" => items.sort_by_key(|a| z(a.category_id)),
        _ => items.sort_by_key(|a| Reverse(z(a.posted_at))),
    }
}

fn usable(ix: &IndexerConfig) -> bool {
    ix.enabled && !ix.url.is_empty() && !ix.api_key.is_empty()
}

fn is_newznab(ix: &IndexerConfig) -> bool {
    ix.kind == "newznab"
}

/// Sucht in allen (oder nur dem mit `only` genannten) aktiven Indexern gleichzeitig.
/// Fehler einzelner Indexer brechen die Suche nicht ab, sondern landen in `errors`.
pub async fn search_indexers(list: &[IndexerConfig], q: &SearchQuery, only: Option<&str>) -> Result<SearchResult, IndexerError> {
    let targets: Vec<&IndexerConfig> =
        list.iter().filter(|ix| usable(ix) && only.is_none_or(|o| o.is_empty() || ix.id == o)).collect();
    if targets.is_empty() {
        return Err(IndexerError::with_status(
            "Kein Indexer eingerichtet – bitte unter Einstellungen → Indexer einen API-Schlüssel eintragen",
            400,
        ));
    }
    let results = join_all(targets.iter().map(|ix| async move {
        if is_newznab(ix) { nz_search(ix, q).await } else { tm_search(ix, q).await }
    }))
    .await;
    let mut out = SearchResult::default();
    for (ix, r) in targets.iter().zip(results) {
        match r {
            Ok(p) => {
                out.items.extend(p.items);
                out.total += p.total;
            }
            Err(e) => out.errors.push(SearchError {
                indexer_id: ix.id.clone(),
                indexer: ix_name(ix, &ix.kind),
                message: scrub(&e.message, &ix.api_key),
            }),
        }
    }
    if targets.len() > 1 || targets.iter().any(|ix| is_newznab(ix)) {
        sort_items(&mut out.items, q.sort.as_deref().unwrap_or("posted_desc"));
    }
    Ok(out)
}

/// Lädt die NZB eines Treffers. Bei Newznab wird `link` nur genutzt, wenn er zur Herkunft des Indexers gehört.
pub async fn fetch_nzb(ix: &IndexerConfig, guid: &str, link: Option<&str>) -> Result<String, IndexerError> {
    if !usable(ix) {
        return Err(IndexerError::with_status("Indexer ist nicht aktiv oder ohne API-Schlüssel", 400));
    }
    let r = if is_newznab(ix) { nz_nzb(ix, guid, link).await } else { tm_nzb(ix, guid).await };
    r.map_err(|mut e| {
        e.message = scrub(&e.message, &ix.api_key);
        e
    })
}

/// Prüft Adresse und Schlüssel eines Indexers; Fehler werden als `{ ok: false, message }` geliefert.
pub async fn test_indexer(ix: &IndexerConfig) -> TestResult {
    if ix.url.is_empty() {
        return TestResult { ok: false, message: "Adresse fehlt".into() };
    }
    if ix.api_key.is_empty() {
        return TestResult { ok: false, message: "API-Schlüssel fehlt".into() };
    }
    let r = if is_newznab(ix) { nz_test(ix).await } else { tm_test(ix).await };
    r.unwrap_or_else(|e| TestResult { ok: false, message: scrub(&e.message, &ix.api_key) })
}

type CapsCache = HashMap<String, (Instant, Vec<Category>)>;
static CAPS_CACHE: LazyLock<Mutex<CapsCache>> = LazyLock::new(|| Mutex::new(HashMap::new()));
const CAPS_TTL: Duration = Duration::from_secs(6 * 3600);

/// Kategorien eines Indexers (6 Stunden zwischengespeichert, je Typ und Adresse).
pub async fn indexer_categories(ix: &IndexerConfig) -> Result<Vec<Category>, IndexerError> {
    let key = format!("{}|{}", ix.kind, ix.url);
    if let Ok(cache) = CAPS_CACHE.lock()
        && let Some((at, cats)) = cache.get(&key)
        && at.elapsed() < CAPS_TTL
    {
        return Ok(cats.clone());
    }
    let cats = if is_newznab(ix) { nz_caps(ix).await } else { tm_caps(ix).await }.map_err(|mut e| {
        e.message = scrub(&e.message, &ix.api_key);
        e
    })?;
    if let Ok(mut cache) = CAPS_CACHE.lock() {
        cache.insert(key, (Instant::now(), cats.clone()));
    }
    Ok(cats)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bases() {
        assert_eq!(tm_base(""), "https://treasure-maps.com/api/v1");
        assert_eq!(tm_base("https://x.example/API/V2/"), "https://x.example/API/V2");
        assert_eq!(tm_base("https://x.example/api/v"), "https://x.example/api/v/api/v1");
        assert_eq!(nz_base("https://idx.example/API/"), "https://idx.example/API");
    }

    #[test]
    fn guid_rules() {
        assert_eq!(guid_from("https://idx.example/details/abc123"), "abc123");
        assert_eq!(guid_from("https://idx.example/DETAILS/a/details/b?x=1#y"), "b");
        assert_eq!(guid_from("nz1"), "nz1");
        assert_eq!(guid_from("https://idx.example/details/"), "https://idx.example/details/");
    }

    #[test]
    fn check_nzb_messages() {
        assert!(check_nzb("<?xml?>\n<NZB xmlns=\"x\">").is_ok());
        assert!(check_nzb("<nzbx>").is_err());
        assert_eq!(check_nzb("{\"error\":{\"message\":\"weg\"}}").unwrap_err().message, "Keine NZB-Datei erhalten: weg");
        assert_eq!(check_nzb("Hallo").unwrap_err().message, "Keine NZB-Datei erhalten");
    }

    #[test]
    fn scrub_hides_key() {
        assert_eq!(scrub("x geheim1 y geheim1", "geheim1"), "x *** y ***");
        assert_eq!(scrub("abc", "ab"), "abc");
        assert_eq!(scrub(&"ä".repeat(400), "").chars().count(), 300);
    }

    #[test]
    fn json_shape_is_camel_case() {
        let it = SearchItem {
            indexer_id: "i".into(),
            indexer: "I".into(),
            guid: "g".into(),
            title: "t".into(),
            size_bytes: 5,
            category: None,
            category_id: Some(1),
            posted_at: None,
            grabs: None,
            files: None,
            comments: None,
            password: Some(0),
            details_url: None,
            download_url: None,
        };
        let v = serde_json::to_value(&it).unwrap();
        for k in ["indexerId", "sizeBytes", "categoryId", "postedAt", "detailsUrl", "downloadUrl"] {
            assert!(v.get(k).is_some(), "{k}");
        }
        assert_eq!(v["postedAt"], Value::Null);
        let c = serde_json::to_value(Category { id: 1, name: "A".into(), subcategories: vec![] }).unwrap();
        assert_eq!(c, serde_json::json!({"id":1,"name":"A","subcategories":[]}));
    }
}
