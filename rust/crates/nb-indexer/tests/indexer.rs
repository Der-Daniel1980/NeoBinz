//! Indexer-Suche: Treasure-Maps (REST v1) und Newznab, gegen lokale Fake-Server (Port von tests/indexer.test.ts).
use nb_core::config::normalize_indexer;
use nb_core::IndexerConfig;
use nb_indexer::*;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;

const KEY: &str = "tm-geheim-1234567890";
const NZB_XML: &str = "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n<nzb xmlns=\"http://www.newzbin.com/DTD/2003/nzb\">\n<file poster=\"t@example\" date=\"1\" subject=\"&quot;datei.bin&quot; yEnc (1/1)\"><groups><group>alt.binaries.test</group></groups><segments><segment bytes=\"20000\" number=\"1\">a@b</segment></segments></file>\n</nzb>\n";

// ---------------------------------------------------------------- kleiner HTTP-Fake-Server

#[derive(Debug, Clone)]
struct Seen {
    /// Pfad samt Query
    url: String,
    headers: HashMap<String, String>,
}

impl Seen {
    fn header(&self, k: &str) -> Option<&str> {
        self.headers.get(k).map(String::as_str)
    }
    fn path(&self) -> &str {
        self.url.split('?').next().unwrap_or("")
    }
    fn param(&self, k: &str) -> Option<String> {
        let q = self.url.split_once('?')?.1;
        url::form_urlencoded::parse(q.as_bytes()).find(|(n, _)| n == k).map(|(_, v)| v.into_owned())
    }
}

struct Reply {
    status: u16,
    headers: Vec<(String, String)>,
    body: Vec<u8>,
}

fn reply_json(status: u16, body: Value) -> Reply {
    Reply { status, headers: vec![("Content-Type".into(), "application/json".into())], body: body.to_string().into_bytes() }
}

fn reply(status: u16, ctype: &str, body: &str) -> Reply {
    Reply { status, headers: vec![("Content-Type".into(), ctype.into())], body: body.as_bytes().to_vec() }
}

fn redirect(to: String) -> Reply {
    Reply { status: 302, headers: vec![("Location".into(), to)], body: vec![] }
}

type Handler = Arc<dyn Fn(&Seen) -> Reply + Send + Sync>;

struct Fake {
    url: String,
    seen: Arc<Mutex<Vec<Seen>>>,
}

impl Fake {
    fn seen(&self) -> Vec<Seen> {
        self.seen.lock().unwrap().clone()
    }
    fn last(&self) -> Seen {
        self.seen().last().cloned().expect("keine Anfrage")
    }
}

async fn read_request(s: &mut tokio::net::TcpStream) -> Option<Seen> {
    let mut buf = Vec::new();
    let mut tmp = [0u8; 4096];
    loop {
        let n = s.read(&mut tmp).await.ok()?;
        if n == 0 {
            return None;
        }
        buf.extend_from_slice(&tmp[..n]);
        if let Some(end) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
            let head = String::from_utf8_lossy(&buf[..end]).into_owned();
            let mut lines = head.split("\r\n");
            let first = lines.next()?;
            let url = first.split(' ').nth(1)?.to_string();
            let headers = lines
                .filter_map(|l| l.split_once(':'))
                .map(|(k, v)| (k.trim().to_ascii_lowercase(), v.trim().to_string()))
                .collect();
            return Some(Seen { url, headers });
        }
    }
}

async fn listen(handler: impl Fn(&Seen) -> Reply + Send + Sync + 'static) -> Fake {
    let l = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://127.0.0.1:{}", l.local_addr().unwrap().port());
    let seen: Arc<Mutex<Vec<Seen>>> = Arc::default();
    let h: Handler = Arc::new(handler);
    let seen2 = seen.clone();
    tokio::spawn(async move {
        loop {
            let Ok((mut s, _)) = l.accept().await else { return };
            let h = h.clone();
            let seen = seen2.clone();
            tokio::spawn(async move {
                let Some(req) = read_request(&mut s).await else { return };
                seen.lock().unwrap().push(req.clone());
                let r = h(&req);
                let mut out = format!("HTTP/1.1 {} X\r\nContent-Length: {}\r\nConnection: close\r\n", r.status, r.body.len());
                for (k, v) in &r.headers {
                    out.push_str(&format!("{k}: {v}\r\n"));
                }
                out.push_str("\r\n");
                let mut bytes = out.into_bytes();
                bytes.extend_from_slice(&r.body);
                let _ = s.write_all(&bytes).await;
                let _ = s.shutdown().await;
            });
        }
    });
    Fake { url, seen }
}

// ---------------------------------------------------------------- Treasure-Maps-Fake

async fn cdn() -> Fake {
    listen(|_| reply(200, "application/x-nzb", NZB_XML)).await
}

async fn tm_server(cdn_url: String, rate_limited: Arc<AtomicBool>) -> Fake {
    listen(move |req| {
        let p = req.path();
        if p == "/api/v1/caps" {
            return reply_json(
                200,
                json!({ "categories": [{ "id": 4000, "name": "PC", "subcategories": [{ "id": 4050, "name": "Games" }] }],
                        "genres": vec![json!({"id":1,"name":"x"}); 50] }),
            );
        }
        if req.header("x-api-key") != Some(KEY) {
            return reply_json(401, json!({ "error": { "status": 401, "code": "unauthorized", "message": "Invalid API key." } }));
        }
        if rate_limited.load(Ordering::SeqCst) {
            return reply_json(
                429,
                json!({ "error": { "status": 429, "code": "rate_limited", "message": "Too many requests.", "retry_after": 60 } }),
            );
        }
        match p {
            "/api/v1/search" => {
                assert_eq!(req.param("q").as_deref(), Some("Linux ISO"));
                reply_json(
                    200,
                    json!({
                        "meta": {}, "pagination": { "limit": 100, "offset": 0, "total": 2 }, "user": {},
                        "items": [
                            { "guid": "g1", "title": "Linux.Mint.22.x64-GRP", "category": { "id": 4020, "name": "PC > ISO" }, "size": 2_900_000_000u64, "files": 40, "grabs": 12, "comments": 1, "password": 0, "posted_at": "2026-12-01T10:00:00Z", "usenet_at": "2026-12-01T09:00:00Z", "links": { "details": "https://treasure-maps.com/details/g1", "download": "x" } },
                            { "guid": "g2", "title": "Geschuetzt.Release-GRP", "category": { "id": 4020, "name": "PC > ISO" }, "size": 100, "files": 1, "comments": 0, "password": 2, "posted_at": "2026-12-02T10:00:00Z", "usenet_at": "2026-12-02T10:00:00Z", "links": {} },
                            { "title": "ohne guid wird ignoriert" }
                        ]
                    }),
                )
            }
            "/api/v1/user" => reply_json(
                200,
                json!({ "user": { "username": "daniel" }, "limits": { "api_current": 3, "api_max": 1000, "download_current": 1, "download_max": 100 } }),
            ),
            "/api/v1/releases/g1/download" => redirect(format!("{cdn_url}/nzb/g1.nzb?token=einmalig")),
            "/api/v1/releases/g2/download" => {
                reply_json(200, json!({ "error": { "status": 404, "code": "not_found", "message": "Resource not found." } }))
            }
            _ => reply_json(404, json!({ "error": { "message": "nope" } })),
        }
    })
    .await
}

fn indexer(v: Value) -> IndexerConfig {
    normalize_indexer(&v)
}

struct Tm {
    cdn: Fake,
    tm: Fake,
    ix: IndexerConfig,
    rate_limited: Arc<AtomicBool>,
}

async fn tm_setup() -> Tm {
    let cdn = cdn().await;
    let rate_limited = Arc::new(AtomicBool::new(false));
    let tm = tm_server(cdn.url.clone(), rate_limited.clone()).await;
    let ix = indexer(json!({ "id": "tm", "type": "treasuremaps", "url": tm.url, "apiKey": KEY }));
    Tm { cdn, tm, ix, rate_limited }
}

fn date_ms(s: &str) -> i64 {
    js::parse_date(s).unwrap()
}

// ---------------------------------------------------------------- Tests

#[test]
fn basis_url_wird_ergaenzt_newznab_endpunkt_ebenso() {
    assert_eq!(tm_base("https://treasure-maps.com/"), "https://treasure-maps.com/api/v1");
    assert_eq!(tm_base("https://treasure-maps.com/api/v1"), "https://treasure-maps.com/api/v1");
    assert_eq!(nz_base("https://idx.example"), "https://idx.example/api");
    assert_eq!(indexer(json!({ "type": "treasuremaps" })).url, "https://treasure-maps.com");
    assert_eq!(indexer(json!({ "url": "idx.example", "type": "newznab" })).url, "https://idx.example");
}

#[tokio::test]
async fn tm_suche_liefert_treffer_mit_groesse_kategorie_passwort() {
    let t = tm_setup().await;
    let r = search_indexers(std::slice::from_ref(&t.ix), &SearchQuery::new("Linux ISO"), None).await.unwrap();
    assert_eq!(r.errors, vec![]);
    assert_eq!(r.total, 2);
    assert_eq!(r.items.len(), 2);
    let (a, b) = (&r.items[0], &r.items[1]);
    assert_eq!(a.title, "Linux.Mint.22.x64-GRP");
    assert_eq!(a.size_bytes, 2_900_000_000);
    assert_eq!(a.category.as_deref(), Some("PC > ISO"));
    assert_eq!(a.grabs, Some(12));
    assert_eq!(a.posted_at, Some(date_ms("2026-12-01T10:00:00Z")));
    assert_eq!(b.password, Some(2));
    let last = t.tm.last();
    assert_eq!(last.header("x-api-key"), Some(KEY), "Schlüssel im Header, nicht in der URL");
    assert!(!last.url.contains(KEY));
    assert_eq!(last.header("user-agent"), Some("NeoBinz/0.1 (+Usenet-Downloader)"));
}

#[tokio::test]
async fn tm_nzb_download_folgt_weiterleitung_ohne_schluessel() {
    let t = tm_setup().await;
    let xml = fetch_nzb(&t.ix, "g1", None).await.unwrap();
    assert!(xml.contains("<nzb"));
    let got = t.cdn.last();
    assert_eq!(got.header("x-api-key"), None, "CDN sieht keinen API-Schlüssel");
    assert!(got.url.contains("token=einmalig"));
    let e = fetch_nzb(&t.ix, "g2", None).await.unwrap_err();
    assert!(e.message.contains("Keine NZB-Datei erhalten: Resource not found"), "{}", e.message);
}

#[tokio::test]
async fn tm_falscher_schluessel_und_limit_geben_klare_meldungen() {
    let t = tm_setup().await;
    let bad = indexer(json!({ "id": "bad", "type": "treasuremaps", "url": t.tm.url, "apiKey": "falsch" }));
    let r = search_indexers(std::slice::from_ref(&bad), &SearchQuery::new("Linux ISO"), None).await.unwrap();
    assert_eq!(r.items.len(), 0);
    assert_eq!(r.errors[0].message, "API-Schlüssel ungültig oder fehlt");
    assert_eq!(test_indexer(&bad).await, TestResult { ok: false, message: "API-Schlüssel ungültig oder fehlt".into() });
    let ok = test_indexer(&t.ix).await;
    assert!(ok.ok);
    assert!(ok.message.contains("angemeldet als daniel · API 3/1000 heute · Downloads 1/100 heute"), "{}", ok.message);
    t.rate_limited.store(true, Ordering::SeqCst);
    let l = search_indexers(std::slice::from_ref(&t.ix), &SearchQuery::new("Linux ISO"), None).await.unwrap();
    assert!(l.errors[0].message.contains("Abfragelimit erreicht – erneut in 60 s"), "{}", l.errors[0].message);
    assert_eq!(l.errors[0].message, "Abfragelimit erreicht – erneut in 60 s (Too many requests.)");
    t.rate_limited.store(false, Ordering::SeqCst);
}

#[tokio::test]
async fn tm_kategorien_ohne_schluessel_zwischengespeichert() {
    let t = tm_setup().await;
    let before = t.tm.seen().len();
    let c1 = indexer_categories(&t.ix).await.unwrap();
    let c2 = indexer_categories(&t.ix).await.unwrap();
    assert_eq!(
        c1,
        vec![Category { id: 4000, name: "PC".into(), subcategories: vec![Subcategory { id: 4050, name: "Games".into() }] }]
    );
    assert_eq!(c2, c1);
    assert_eq!(t.tm.seen().len() - before, 1, "nur eine Anfrage");
    assert_eq!(t.tm.last().header("x-api-key"), None, "Caps ohne Schlüssel");
    assert_eq!(serde_json::to_value(&c1).unwrap(), json!([{ "id": 4000, "name": "PC", "subcategories": [{ "id": 4050, "name": "Games" }] }]));
}

#[tokio::test]
async fn kein_aktiver_indexer_und_ein_kaputter_stoppt_die_anderen_nicht() {
    let t = tm_setup().await;
    let e = search_indexers(&[], &SearchQuery::new("x"), None).await.unwrap_err();
    assert!(e.message.contains("Kein Indexer eingerichtet"));
    assert_eq!(e.status, 400);
    let mut off = t.ix.clone();
    off.enabled = false;
    let e = search_indexers(&[off], &SearchQuery::new("x"), None).await.unwrap_err();
    assert!(e.message.contains("Kein Indexer eingerichtet"));
    let dead = indexer(json!({ "id": "dead", "name": "Tot", "type": "treasuremaps", "url": "http://127.0.0.1:1", "apiKey": "x" }));
    let r = search_indexers(&[dead, t.ix.clone()], &SearchQuery::new("Linux ISO"), None).await.unwrap();
    assert_eq!(r.items.len(), 2);
    assert_eq!(r.errors.len(), 1);
    assert!(r.errors[0].message.contains("Indexer nicht erreichbar"), "{}", r.errors[0].message);
    assert_eq!(r.errors[0].indexer, "Tot");
    assert_eq!(r.items[0].guid, "g2", "mehrere Indexer: neueste zuerst");
    // „only“ wählt einen Indexer aus
    let r = search_indexers(std::slice::from_ref(&t.ix), &SearchQuery::new("Linux ISO"), Some("tm")).await.unwrap();
    assert_eq!(r.items.len(), 2);
    assert!(search_indexers(std::slice::from_ref(&t.ix), &SearchQuery::new("x"), Some("anderer")).await.is_err());
}

#[test]
fn newznab_rss_wird_gelesen_fehlercode_100_ist_schluessel_ungueltig() {
    let ix = indexer(json!({ "id": "nz", "name": "NZ", "type": "newznab", "url": "https://idx.example", "apiKey": "k123" }));
    let xml = r#"<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:newznab="http://www.newznab.com/DTD/2010/feeds/attributes/"><channel>
<newznab:response offset="0" total="57"/>
<item><title>Film.2026.German.1080p &amp; Mehr-GRP</title><guid isPermaLink="true">https://idx.example/details/abc123</guid>
<link>https://idx.example/getnzb/abc123.nzb&amp;i=1&amp;r=k123</link><comments>https://idx.example/details/abc123#comments</comments>
<pubDate>Tue, 01 Dec 2026 10:00:00 +0000</pubDate><category>Movies &gt; HD</category>
<enclosure url="https://idx.example/getnzb/abc123.nzb" length="123" type="application/x-nzb"/>
<newznab:attr name="category" value="2040"/><newznab:attr name="size" value="4500000000"/><newznab:attr name="grabs" value="7"/><newznab:attr name="password" value="1"/></item>
</channel></rss>"#;
    let r = parse_newznab(&ix, xml).unwrap();
    assert_eq!(r.total, 57);
    let it = &r.items[0];
    assert_eq!(it.title, "Film.2026.German.1080p & Mehr-GRP");
    assert_eq!(it.guid, "abc123");
    assert_eq!(it.size_bytes, 4_500_000_000);
    assert_eq!(it.category_id, Some(2040));
    assert_eq!(it.category.as_deref(), Some("Movies > HD"));
    assert_eq!(it.grabs, Some(7));
    assert_eq!(it.password, Some(1));
    assert_eq!(it.posted_at, Some(date_ms("2026-12-01T10:00:00Z")));
    assert_eq!(it.details_url.as_deref(), Some("https://idx.example/details/abc123"));
    assert_eq!(it.download_url.as_deref(), Some("https://idx.example/getnzb/abc123.nzb&i=1&r=k123"));
    assert_eq!(it.indexer, "NZ");
    let e = parse_newznab(&ix, r#"<error code="100" description="Incorrect user credentials"/>"#).unwrap_err();
    assert!(e.message.contains("API-Schlüssel ungültig"));
    assert_eq!(e.status, 401);
    // andere Fehlercodes: Beschreibung ohne Schlüssel
    let e = parse_newznab(&ix, r#"<error code="900" description="Fehler mit k123 drin"/>"#).unwrap_err();
    assert_eq!(e.message, "Indexer-Fehler 900: Fehler mit *** drin");
}

#[tokio::test]
async fn newznab_suche_und_nzb_download_ueber_den_dienst() {
    // Port des Indexer-Teils von „HTTP-API: Suche über NeoBinz und Laden …“ (der HTTP-Teil gehört zur App)
    let base_url: Arc<Mutex<String>> = Arc::default();
    let b2 = base_url.clone();
    let nz = listen(move |req| {
        let me = b2.lock().unwrap().clone();
        match (req.path(), req.param("t").as_deref()) {
            ("/api", Some("search")) => reply(
                200,
                "application/rss+xml",
                &format!("<rss><channel><item><title>Newznab.Release-GRP</title><guid>nz1</guid><link>{me}/dl/nz1?apikey=nzkey</link><newznab:attr name=\"size\" value=\"999\"/></item></channel></rss>"),
            ),
            ("/api", Some("get")) => reply(200, "application/x-nzb", NZB_XML),
            ("/dl/nz1", _) => reply(200, "application/x-nzb", NZB_XML),
            _ => reply(404, "text/plain", ""),
        }
    })
    .await;
    *base_url.lock().unwrap() = nz.url.clone();
    let t = tm_setup().await;
    let nzix = indexer(json!({ "id": "nz", "name": "NZ", "type": "newznab", "url": nz.url, "apiKey": "nzkey" }));
    let r = search_indexers(&[t.ix.clone(), nzix.clone()], &SearchQuery::new("Linux ISO"), None).await.unwrap();
    assert_eq!(r.items.len(), 3, "{:?}", r.errors);
    let s = nz.seen().into_iter().find(|s| s.param("t").as_deref() == Some("search")).unwrap();
    assert_eq!(s.param("apikey").as_deref(), Some("nzkey"));
    assert_eq!(s.param("q").as_deref(), Some("Linux ISO"));
    assert_eq!(s.param("extended").as_deref(), Some("1"));
    assert_eq!(s.param("limit").as_deref(), Some("100"));
    let item = r.items.iter().find(|i| i.guid == "nz1").unwrap();
    assert_eq!(item.size_bytes, 999);
    let link = item.download_url.clone().unwrap();
    assert!(link.ends_with("/dl/nz1?apikey=nzkey"));
    // Link derselben Herkunft wird genutzt
    let xml = fetch_nzb(&nzix, "nz1", Some(&link)).await.unwrap();
    assert!(xml.contains("<nzb"));
    assert_eq!(nz.seen().iter().filter(|s| s.path() == "/dl/nz1").count(), 1);
    // fremder Link wird nie angefragt: stattdessen t=get beim Indexer selbst
    let xml = fetch_nzb(&nzix, "nz1", Some("http://evil.example/x")).await.unwrap();
    assert!(xml.contains("<nzb"));
    let g = nz.last();
    assert_eq!((g.path(), g.param("t").as_deref(), g.param("id").as_deref()), ("/api", Some("get"), Some("nz1")));
    // kaputter Treasure-Maps-Treffer → Fehler
    assert!(fetch_nzb(&t.ix, "g2", None).await.is_err());
    // abgeschalteter Indexer
    let mut off = nzix.clone();
    off.enabled = false;
    assert_eq!(fetch_nzb(&off, "nz1", None).await.unwrap_err().status, 400);
    // Test-Knopf
    let ok = test_indexer(&nzix).await;
    assert_eq!(ok, TestResult { ok: true, message: "Schlüssel gültig (1 Treffer für „test“)".into() });
}

#[tokio::test]
async fn tm_umleitung_der_suche_gibt_fremdem_ziel_den_schluessel_nicht() {
    let fremd = listen(|_| reply_json(200, json!({ "pagination": { "total": 0 }, "items": [] }))).await;
    let fu = fremd.url.clone();
    let umleiter = listen(move |_| redirect(format!("{fu}/api/v1/search?q=x"))).await;
    let ix = indexer(json!({ "id": "u", "type": "treasuremaps", "url": umleiter.url, "apiKey": KEY }));
    let r = search_indexers(std::slice::from_ref(&ix), &SearchQuery::new("x"), None).await.unwrap();
    assert_eq!(r.errors, vec![]);
    test_indexer(&ix).await;
    assert_eq!(umleiter.seen()[0].header("x-api-key"), Some(KEY));
    assert!(fremd.seen().len() >= 2);
    assert!(fremd.seen().iter().all(|r| r.header("x-api-key").is_none()));
}

#[tokio::test]
async fn zu_viele_weiterleitungen_und_fehlerseiten_ohne_schluessel() {
    let loop_srv: Arc<Mutex<String>> = Arc::default();
    let l2 = loop_srv.clone();
    let s = listen(move |req| {
        if req.path().starts_with("/api/v1/search") {
            return redirect(format!("{}/api/v1/search?n=1", l2.lock().unwrap()));
        }
        // Server schreibt den Schlüssel in seine Fehlermeldung
        reply_json(500, json!({ "error": { "message": format!("kaputt bei {KEY}") } }))
    })
    .await;
    *loop_srv.lock().unwrap() = s.url.clone();
    let ix = indexer(json!({ "id": "l", "type": "treasuremaps", "url": s.url, "apiKey": KEY }));
    let r = search_indexers(std::slice::from_ref(&ix), &SearchQuery::new("x"), None).await.unwrap();
    assert_eq!(r.errors[0].message, "Zu viele Weiterleitungen");
    let t = test_indexer(&ix).await;
    assert_eq!(t, TestResult { ok: false, message: "Indexer-Fehler 500: kaputt bei ***".into() });
    assert!(!serde_json::to_string(&r).unwrap().contains(KEY));
}

#[test]
fn adresse_mit_api_sortierung_kaputte_xml_zeichen_cdata() {
    assert_eq!(tm_base("https://treasure-maps.com/api"), "https://treasure-maps.com/api/v1");
    let mk = |title: &str, size: i64, grabs: i64| SearchItem {
        indexer_id: "i".into(),
        indexer: "I".into(),
        guid: title.into(),
        title: title.into(),
        size_bytes: size,
        category: None,
        category_id: None,
        posted_at: None,
        grabs: Some(grabs),
        files: None,
        comments: None,
        password: None,
        details_url: None,
        download_url: None,
    };
    let mut items = vec![mk("b", 1, 5), mk("a", 3, 1), mk("c", 2, 9)];
    let titles = |v: &[SearchItem]| v.iter().map(|x| x.title.clone()).collect::<Vec<_>>();
    sort_items(&mut items, "size_desc");
    assert_eq!(titles(&items), ["a", "c", "b"]);
    sort_items(&mut items, "name_asc");
    assert_eq!(titles(&items), ["a", "b", "c"]);
    sort_items(&mut items, "stats_desc");
    assert_eq!(titles(&items), ["c", "b", "a"]);
    let ix = indexer(json!({ "id": "nz", "type": "newznab", "url": "https://idx.example", "apiKey": "k" }));
    let r = parse_newznab(
        &ix,
        "<rss><channel><item><title>Kaputt &#x110000; &#99999999; ok</title><guid>1</guid></item><item><title><![CDATA[A &amp; B]]></title><guid>2</guid></item></channel></rss>",
    )
    .unwrap();
    assert_eq!(r.items[0].title, "Kaputt \u{fffd} \u{fffd} ok");
    assert_eq!(r.items[1].title, "A &amp; B");
}

#[tokio::test]
async fn newznab_caps_und_fehlerstatus() {
    let s = listen(|req| match req.param("t").as_deref() {
        Some("caps") => reply(
            200,
            "application/xml",
            r#"<caps><categories><category id="2000" name="Movies"><subcat id="2040" name="HD"/><subcat id="2045" name="UHD"/></category><category id="3000" name="Audio"/><category name="ohne id"/></categories></caps>"#,
        ),
        _ => reply(429, "text/plain", "slow down"),
    })
    .await;
    let ix = indexer(json!({ "id": "nzc", "type": "newznab", "url": s.url, "apiKey": "capskey" }));
    let c = indexer_categories(&ix).await.unwrap();
    assert_eq!(
        c,
        vec![
            Category {
                id: 2000,
                name: "Movies".into(),
                subcategories: vec![Subcategory { id: 2040, name: "HD".into() }, Subcategory { id: 2045, name: "UHD".into() }]
            },
            Category { id: 3000, name: "Audio".into(), subcategories: vec![] },
        ]
    );
    let r = search_indexers(std::slice::from_ref(&ix), &SearchQuery::new("x"), None).await.unwrap();
    assert_eq!(r.errors[0].message, "Abfragelimit erreicht");
    let e = fetch_nzb(&ix, "a", None).await.unwrap_err();
    assert_eq!((e.message.as_str(), e.status), ("Download-Limit erreicht", 429));
}
