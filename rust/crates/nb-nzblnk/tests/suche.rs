//! Direktsuche und Suchseiten gegen Mock-Server (nie gegen echte).
use nb_nntp::NntpOptions;
use nb_nzblnk::*;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::TcpListener;

/// 16.01.2025 00:00 UTC
const T0: i64 = 1_736_985_600;
const FIRST: u64 = 1000;
const LAST: u64 = 60_999;

#[derive(Default)]
struct Mock {
    /// nur OVER, kein XOVER
    only_over: bool,
    /// so viele XOVER-Antworten brechen nach einigen Zeilen ab
    drops: AtomicUsize,
    /// höchstens so viele Verbindungen gleichzeitig (0 = beliebig)
    max: usize,
    open: AtomicUsize,
    peak: AtomicUsize,
    rejected: AtomicUsize,
    lines: AtomicUsize,
}

/// Artikel n: 10 s Abstand, Artikel 20 000–24 999 fehlen (gelöscht), der gesuchte Post steht ab 30 000.
fn line(n: u64) -> Option<String> {
    if (20_000..25_000).contains(&n) {
        return None;
    }
    let date = chrono::DateTime::from_timestamp(T0 + (n as i64 - 30_000) * 10, 0).unwrap().to_rfc2822();
    let subject = match n {
        // zwei Dateien zu 3 und 2 Segmenten, dazu ein kleiner Nebenpost
        30_000..=30_002 => format!("[1/2] - \"Such.Mich.rar\" yEnc ({}/3)", n - 29_999),
        30_003..=30_004 => format!("[2/2] - \"such.mich.par2\" yEnc ({}/2)", n - 30_002),
        30_010 => "Info zu such.mich \"info.nfo\" yEnc (1/1)".to_string(),
        // gleicher Text, aber weit außerhalb des Zeitraums
        50_000 => "[1/1] - \"such.mich.spaeter\" yEnc (1/1)".to_string(),
        _ => format!("anderes {n} (1/1)"),
    };
    Some(format!("{n}\t{subject}\tposter <p@x>\t{date}\t<{n}@test>\t\t700000\t5000\r\n"))
}

async fn start(m: Mock) -> (u16, Arc<Mock>) {
    let l = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = l.local_addr().unwrap().port();
    let m = Arc::new(m);
    let m2 = m.clone();
    tokio::spawn(async move {
        loop {
            let (sock, _) = l.accept().await.unwrap();
            let m = m2.clone();
            tokio::spawn(async move {
                let open = m.open.fetch_add(1, Ordering::SeqCst) + 1;
                m.peak.fetch_max(open, Ordering::SeqCst);
                let _ = serve(sock, &m, open).await;
                m.open.fetch_sub(1, Ordering::SeqCst);
            });
        }
    });
    (port, m)
}

async fn serve(sock: tokio::net::TcpStream, m: &Mock, open: usize) -> std::io::Result<()> {
    let (rd, mut wr) = sock.into_split();
    let mut rd = BufReader::new(rd).lines();
    if m.max > 0 && open > m.max {
        m.rejected.fetch_add(1, Ordering::SeqCst);
        return wr.write_all(b"502 too many connections\r\n").await;
    }
    wr.write_all(b"200 bereit\r\n").await?;
    let mut group = false;
    while let Some(cmd) = rd.next_line().await? {
        let mut w = cmd.split(' ');
        match (w.next().unwrap(), w.next().unwrap_or("")) {
            ("GROUP", "alt.binaries.test") => {
                group = true;
                wr.write_all(format!("211 {} {FIRST} {LAST} alt.binaries.test\r\n", LAST - FIRST).as_bytes()).await?;
            }
            ("GROUP", _) => wr.write_all(b"411 no such group\r\n").await?,
            ("XOVER", _) if m.only_over => wr.write_all(b"500 what?\r\n").await?,
            ("XOVER" | "OVER", r) => {
                assert!(group, "erst GROUP");
                if m.max > 0 {
                    // langsam genug, dass alle Verbindungen gleichzeitig gebraucht werden
                    tokio::time::sleep(Duration::from_millis(150)).await;
                }
                let (a, b) = r.split_once('-').unwrap();
                let (a, b): (u64, u64) = (a.parse().unwrap(), b.parse().unwrap());
                let mut out = String::from("224 kommt\r\n");
                let drop = b - a > 2000 && take_one(&m.drops);
                for l in (a.max(FIRST)..=b.min(LAST)).filter_map(line).take(if drop { 700 } else { usize::MAX }) {
                    out.push_str(&l);
                    m.lines.fetch_add(1, Ordering::SeqCst);
                }
                if drop {
                    out.push_str("99");
                    wr.write_all(out.as_bytes()).await?;
                    return Ok(());
                }
                out.push_str(".\r\n");
                wr.write_all(out.as_bytes()).await?;
            }
            ("QUIT", _) => return wr.write_all(b"205 bye\r\n").await,
            _ => wr.write_all(b"500 unbekannt\r\n").await?,
        }
    }
    Ok(())
}

fn server(port: u16, connections: usize) -> DirectServer {
    DirectServer {
        opts: NntpOptions { host: "127.0.0.1".into(), port, timeout_ms: Some(5000), ..Default::default() },
        connections,
    }
}

struct Direct(DirectServer);
impl DirectSource for Direct {
    fn acquire(&self) -> DirectFuture<'_> {
        Box::pin(async { DirectPermit { server: self.0.clone(), hold: Box::new(()) } })
    }
}

fn opts() -> DirectOptions {
    DirectOptions { step: 3000, retry_delay: Duration::from_millis(30), ..Default::default() }
}

fn link(s: &str) -> NzbLink {
    parse_link(&format!("nzblnk:?h=SUCH.mich&{s}")).unwrap()
}

type Seen = Arc<Mutex<Vec<Progress>>>;
fn progress() -> (OnProgress, Seen) {
    let seen: Seen = Default::default();
    let s = seen.clone();
    (Arc::new(move |p| s.lock().unwrap().push(p)), seen)
}

async fn run(m: Mock, conns: usize, l: &str) -> (Result<Vec<nb_core::NzbDocument>, SearchError>, Arc<Mock>, Vec<Progress>) {
    let (port, m) = start(m).await;
    let (on, seen) = progress();
    let r = tokio::time::timeout(Duration::from_secs(20), direct_search(&link(l), &server(port, conns), &opts(), &on)).await.expect("hängt");
    let seen = seen.lock().unwrap().clone();
    (r, m, seen)
}

/// Prüft den gesuchten Post (und dass nichts außerhalb des Zeitraums dabei ist).
fn check(docs: &[nb_core::NzbDocument]) {
    assert_eq!(docs.len(), 2, "{docs:?}");
    let d = docs.iter().find(|d| d.files.len() == 2).expect("Post mit zwei Dateien");
    assert_eq!(d.files[0].segments.iter().map(|s| s.message_id.as_str()).collect::<Vec<_>>(), ["30000@test", "30001@test", "30002@test"]);
    assert_eq!(d.files[1].segments.len(), 2);
    assert!(assess(d).complete());
}

#[tokio::test]
async fn findet_den_post_im_zeitraum() {
    let (r, m, seen) = run(Mock::default(), 4, &format!("g=a.b.test&d={T0}")).await;
    check(&r.unwrap());
    // ±12 h = 8640 Artikel, nicht alle 60 000
    assert!(m.lines.load(Ordering::SeqCst) < 20_000, "{}", m.lines.load(Ordering::SeqCst));
    let pct: Vec<f64> = seen.iter().filter_map(|p| if let Progress::Percent(x) = p { Some(*x) } else { None }).collect();
    assert!(pct.is_sorted() && pct.last() == Some(&100.0), "{pct:?}");
}

#[tokio::test]
async fn abbrueche_und_over_ohne_x() {
    let (r, _, _) = run(Mock { drops: AtomicUsize::new(4), only_over: true, ..Default::default() }, 3, &format!("g=a.b.test&d={T0}")).await;
    check(&r.unwrap());
}

#[tokio::test]
async fn verbindungslimit_bremst_nur() {
    let (r, m, _) = run(Mock { max: 2, ..Default::default() }, 8, &format!("g=a.b.test&d={T0}")).await;
    check(&r.unwrap());
    assert!(m.rejected.load(Ordering::SeqCst) > 0);
}

#[tokio::test]
async fn dauerhafte_fehler_enden_mit_meldung() {
    let (r, _, _) = run(Mock { drops: AtomicUsize::new(usize::MAX), ..Default::default() }, 2, &format!("g=a.b.fehlt&g=a.b.weg&d={T0}")).await;
    let e = r.unwrap_err().to_string();
    assert!(e.contains("alt.binaries.fehlt gibt es auf dem Server nicht") && e.contains("alt.binaries.weg"), "{e}");
    let (on, _) = progress();
    let e = direct_search(&link(&format!("g=a.b.test&d={T0}")), &server(1, 2), &opts(), &on).await.unwrap_err();
    assert!(e.to_string().contains("Verbindung abgelehnt"), "{e}");
}

#[tokio::test]
async fn zeitraum_ausserhalb_der_gruppe() {
    let (r, _, _) = run(Mock::default(), 2, "g=a.b.test&d=01.01.2015").await;
    assert!(r.unwrap_err().to_string().contains("älter"));
    let (r, _, _) = run(Mock::default(), 2, "g=a.b.test&d=01.01.2030").await;
    assert!(r.unwrap_err().to_string().contains("noch keine Artikel"));
}

#[tokio::test]
async fn ohne_gruppe_oder_datum() {
    let (on, _) = progress();
    for (l, t) in [("d=01.01.2025", "keine Usenet-Gruppe"), ("g=a.b.test", "kein (gültiges) Datum")] {
        let e = direct_search(&link(l), &server(1, 2), &opts(), &on).await.unwrap_err();
        assert!(e.to_string().contains(t), "{e}");
    }
}

// ------------------------------------------------------------------ Suchseiten

const NZB: &str = r#"<?xml version="1.0"?><nzb xmlns="http://www.newzbin.com/DTD/2003/nzb"><file poster="p" date="1" subject="[1/1] - &quot;a.rar&quot; yEnc (1/SEGS)"><groups><group>g</group></groups><segments><segment bytes="10" number="1">1@x</segment></segments></file></nzb>"#;

/// Einfacher HTTP-Server; `answer` bekommt den Pfad und liefert Status und Inhalt.
async fn http(answer: impl Fn(&str) -> (u16, String) + Send + Sync + 'static) -> (String, Arc<Mutex<Vec<String>>>) {
    let l = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", l.local_addr().unwrap());
    let seen: Arc<Mutex<Vec<String>>> = Default::default();
    let (s2, answer) = (seen.clone(), Arc::new(answer));
    tokio::spawn(async move {
        loop {
            let (mut sock, _) = l.accept().await.unwrap();
            let mut buf = vec![0u8; 8192];
            let n = sock.read(&mut buf).await.unwrap_or(0);
            let req = String::from_utf8_lossy(&buf[..n]).into_owned();
            let path = req.split(' ').nth(1).unwrap_or("").to_string();
            s2.lock().unwrap().push(path.clone());
            let (code, body) = answer(&path);
            let _ = sock.write_all(format!("HTTP/1.1 {code} X\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()).as_bytes()).await;
        }
    });
    (base, seen)
}

fn sites(base: &str) -> Vec<Site> {
    SITES.iter().map(|(id, kind, name, _)| Site { kind: *kind, name: name.to_string(), base: format!("{base}/{id}") }).collect()
}

fn client() -> reqwest::Client {
    reqwest::Client::builder().use_preconfigured_tls(tls()).no_proxy().timeout(Duration::from_secs(5)).build().unwrap()
}
fn tls() -> rustls::ClientConfig {
    #[allow(deprecated)]
    let provider = Arc::new(rustls::crypto::ring::default_provider());
    rustls::ClientConfig::builder_with_provider(provider)
        .with_safe_default_protocol_versions()
        .unwrap()
        .with_root_certificates(rustls::RootCertStore::empty())
        .with_no_client_auth()
}

#[tokio::test]
async fn vollstaendige_nzb_beendet_die_suche_unvollstaendige_nicht() {
    let (base, seen) = http(|p| match p {
        p if p.starts_with("/nzbindex/api/search") => (200, r#"{"data":{"content":[{"id":7}]}}"#.into()),
        "/nzbindex/api/download/7.nzb" => (200, NZB.replace("SEGS", "50")),
        p if p.starts_with("/nzbking/?q=") => (200, r#"<a href="/nzb:k1/">"#.into()),
        "/nzbking/nzb:k1/" => (200, NZB.replace("SEGS", "1")),
        _ => (404, String::new()),
    })
    .await;
    let (on, steps) = progress();
    let plan = SearchPlan { sites: sites(&base), ..Default::default() };
    let f = find_nzb(&link("t=x"), &plan, &client(), &on).await.unwrap();
    assert_eq!((f.source.as_str(), f.check.complete()), ("NZBKing", true));
    assert!(!seen.lock().unwrap().iter().any(|p| p.contains("binsearch")), "Binsearch wird nicht mehr gebraucht");
    assert!(steps.lock().unwrap().iter().any(|p| matches!(p, Progress::Source { name, text, ok: false } if name == "NZBIndex" && text.contains("zu unvollständig"))));
}

#[tokio::test]
async fn ausfall_einer_seite_und_nichts_gefunden() {
    let (base, _) = http(|p| if p.starts_with("/nzbindex") { (503, String::new()) } else { (200, "<html></html>".into()) }).await;
    let (on, _) = progress();
    let plan = SearchPlan { sites: sites(&base), direct: None, direct_note: Some("kein Server".into()) };
    let e = find_nzb(&link(""), &plan, &client(), &on).await.unwrap_err().to_string();
    assert_eq!(e, "Keine NZB gefunden – NZBIndex: antwortet mit HTTP 503");
}

#[tokio::test]
async fn direktsuche_springt_ein() {
    let (base, _) = http(|p| if p.contains("nzbindex") { (200, r#"{"data":{"content":[]}}"#.into()) } else { (200, String::new()) }).await;
    let (port, _) = start(Mock::default()).await;
    let (on, _) = progress();
    let plan = SearchPlan { sites: sites(&base), direct: Some(Arc::new(Direct(server(port, 3)))), direct_note: None };
    let f = find_nzb(&link(&format!("g=a.b.test&d={T0}")), &plan, &client(), &on).await.unwrap();
    // der größere vollständige Post gewinnt gegen die einzelne Info-Datei
    assert_eq!((f.source.as_str(), f.check.files, f.check.segments), ("Direktsuche", 2, 5));
}

fn take_one(a: &AtomicUsize) -> bool {
    let n = a.load(Ordering::SeqCst);
    n > 0 && a.compare_exchange(n, n - 1, Ordering::SeqCst, Ordering::SeqCst).is_ok()
}
