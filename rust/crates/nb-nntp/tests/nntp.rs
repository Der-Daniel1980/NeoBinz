//! Port von tests/nntp.test.ts (+ TLS- und Limit-Tests).
mod mock;

use std::collections::HashMap;
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::{Duration, Instant};

use mock::{MockOptions, make_test_release, random_bytes, start_mock_nntp};
use nb_nntp::{Error, NntpConnection, NntpOptions, test_server};
use nb_nzb::{decode_yenc, parse_nzb};

fn opts(port: u16) -> NntpOptions {
    NntpOptions {
        host: "127.0.0.1".into(),
        port,
        ssl: false,
        reject_unauthorized: true,
        username: String::new(),
        password: String::new(),
        timeout_ms: None,
    }
}

fn auth(port: u16, user: &str, pass: &str) -> NntpOptions {
    NntpOptions { username: user.into(), password: pass.into(), ..opts(port) }
}

fn articles(list: &[(&str, &[u8])]) -> HashMap<String, Vec<u8>> {
    list.iter().map(|(k, v)| (k.to_string(), v.to_vec())).collect()
}

fn nntp_err(e: Error) -> nb_nntp::NntpError {
    match e {
        Error::Nntp(n) => n,
        other => panic!("NntpError erwartet, bekommen: {other:?}"),
    }
}

#[tokio::test]
async fn verbindung_ohne_auth_body_liefert_den_rumpf_statistik_wird_gezaehlt() {
    let payload = b"line1\r\nline2\r\n";
    let mock = start_mock_nntp(MockOptions { articles: articles(&[("a@x", payload)]), ..Default::default() }).await;
    let c = NntpConnection::new(opts(mock.port));
    let bytes = Arc::new(AtomicUsize::new(0));
    let b2 = bytes.clone();
    c.set_on_bytes(Some(Arc::new(move |n| {
        b2.fetch_add(n, Ordering::SeqCst);
    })));
    c.connect().await.unwrap();
    assert!(c.connected());
    let body = c.body("a@x").await.unwrap();
    assert_eq!(body, payload, "{:?}", String::from_utf8_lossy(&body));
    assert!(bytes.load(Ordering::SeqCst) > payload.len());
    // mit spitzen Klammern
    assert_eq!(c.body("<a@x>").await.unwrap(), payload);
    assert_eq!(mock.stats.body_requests(), 2);
    c.quit().await;
    assert!(!c.connected());
    c.close();
    mock.close().await;
}

#[tokio::test]
async fn authentifizierung_erfolgreich() {
    let mock = start_mock_nntp(MockOptions {
        articles: articles(&[("a@x", b"ok\r\n")]),
        username: Some("u".into()),
        password: Some("p".into()),
        ..Default::default()
    })
    .await;
    let c = NntpConnection::open(auth(mock.port, "u", "p")).await.unwrap();
    assert_eq!(c.body("a@x").await.unwrap(), b"ok\r\n");
    c.close();
    mock.close().await;
}

#[tokio::test]
async fn authentifizierung_fehlgeschlagen_nntp_error_deutsch_nicht_verbunden() {
    let mock = start_mock_nntp(MockOptions { username: Some("u".into()), password: Some("p".into()), ..Default::default() }).await;
    let c = NntpConnection::new(auth(mock.port, "u", "falsch"));
    let e = nntp_err(c.connect().await.unwrap_err());
    assert_eq!(e.code, 481);
    assert!(e.message.contains("Anmeldung fehlgeschlagen"), "{}", e.message);
    assert!(!e.limit);
    assert!(!c.connected());
    c.close();
    mock.close().await;
}

#[tokio::test]
async fn code_430_article_not_found_verbindung_bleibt_benutzbar() {
    let mock = start_mock_nntp(MockOptions { articles: articles(&[("da@x", b"da\r\n")]), ..Default::default() }).await;
    let c = NntpConnection::open(opts(mock.port)).await.unwrap();
    match c.body("fehlt@x").await {
        Err(Error::ArticleNotFound(e)) => {
            assert_eq!(e.code, 430);
            assert_eq!(e.message_id, "fehlt@x");
        }
        other => panic!("ArticleNotFound erwartet: {other:?}"),
    }
    assert!(c.connected());
    assert_eq!(c.body("da@x").await.unwrap(), b"da\r\n");
    c.close();
    mock.close().await;
}

#[tokio::test]
async fn dot_stuffing_zeilen_mit_fuehrenden_punkten_kommen_unveraendert_an() {
    let raw: &[u8] = b".hidden\r\n..two\r\n.\r\n...\r\nnormal\r\n.last\r\n";
    let mock = start_mock_nntp(MockOptions { articles: articles(&[("d@x", raw)]), ..Default::default() }).await;
    let c = NntpConnection::open(opts(mock.port)).await.unwrap();
    assert_eq!(c.body("d@x").await.unwrap(), raw, "Punktzeilen");
    c.close();
    mock.close().await;
}

#[tokio::test]
async fn terminator_und_punktzeilen_ueber_tcp_chunkgrenzen_1_byte_pakete() {
    let raw: &[u8] = b".a\r\n..b\r\n.\r\nende\r\n.\r\n";
    let mock = start_mock_nntp(MockOptions {
        articles: articles(&[("s@x", raw), ("t@x", b"x\r\n")]),
        chunk_size: 1,
        ..Default::default()
    })
    .await;
    let c = NntpConnection::open(opts(mock.port)).await.unwrap();
    assert_eq!(c.body("s@x").await.unwrap(), raw);
    // Folgekommando funktioniert → Terminator sauber verbraucht
    assert_eq!(c.body("t@x").await.unwrap(), b"x\r\n");
    c.close();
    mock.close().await;
}

#[tokio::test]
async fn chunk_groessen_2_bis_7_liefern_identische_ergebnisse() {
    let raw: &[u8] = b".\r\n..\r\n.x\r\n\r\n.\r\nabc\r\n";
    for chunk_size in [2usize, 3, 4, 5, 7] {
        let mock = start_mock_nntp(MockOptions { articles: articles(&[("s@x", raw)]), chunk_size, ..Default::default() }).await;
        let c = NntpConnection::open(opts(mock.port)).await.unwrap();
        assert_eq!(c.body("s@x").await.unwrap(), raw, "chunkSize {chunk_size}");
        c.close();
        mock.close().await;
    }
}

#[tokio::test]
async fn timeout_fehler_und_connected_false() {
    let mock =
        start_mock_nntp(MockOptions { articles: articles(&[("a@x", b"x\r\n")]), hang_on_body: true, ..Default::default() })
            .await;
    let c = NntpConnection::open(NntpOptions { timeout_ms: Some(250), ..opts(mock.port) }).await.unwrap();
    let t0 = Instant::now();
    let e = nntp_err(c.body("a@x").await.unwrap_err());
    assert!(e.message.contains("Zeitüberschreitung"), "{}", e.message);
    assert!(t0.elapsed() < Duration::from_secs(3));
    assert!(!c.connected());
    assert!(matches!(c.body("a@x").await, Err(Error::Nntp(_))));
    c.close();
    mock.close().await;
}

#[tokio::test]
async fn verbindungsabbruch_mitten_im_download_fehler_connected_false() {
    let big = format!("{}\r\n", hex::encode(random_bytes(5000))); // 10000 Zeichen, eine Zeile
    let mock = start_mock_nntp(MockOptions {
        articles: articles(&[("a@x", big.as_bytes())]),
        drop_after_bytes: Some(3000),
        ..Default::default()
    })
    .await;
    let c = NntpConnection::open(opts(mock.port)).await.unwrap();
    assert!(matches!(c.body("a@x").await, Err(Error::Nntp(_))));
    assert!(!c.connected());
    c.close();
    mock.close().await;
}

#[tokio::test]
async fn kommandos_werden_serialisiert_parallele_body_aufrufe() {
    let mut arts = HashMap::new();
    for i in 0..20 {
        arts.insert(format!("m{i}@x"), format!("inhalt {i}\r\n").into_bytes());
    }
    let mock = start_mock_nntp(MockOptions { articles: arts, latency_ms: 2, ..Default::default() }).await;
    let c = NntpConnection::open(opts(mock.port)).await.unwrap();
    let ids: Vec<String> = (0..20).map(|i| format!("m{i}@x")).collect();
    let res = futures_util::future::join_all(ids.iter().map(|k| c.body(k))).await;
    for (i, b) in res.into_iter().enumerate() {
        assert_eq!(b.unwrap(), format!("inhalt {i}\r\n").into_bytes());
    }
    // auch über mehrere Tasks (Arc)
    let c = Arc::new(c);
    let mut handles = Vec::new();
    for i in 0..20 {
        let c = c.clone();
        handles.push(tokio::spawn(async move { (i, c.body(&format!("m{i}@x")).await) }));
    }
    for h in handles {
        let (i, b) = h.await.unwrap();
        assert_eq!(b.unwrap(), format!("inhalt {i}\r\n").into_bytes());
    }
    c.close();
    mock.close().await;
}

#[tokio::test]
async fn ungueltige_message_id_crlf_injection_wird_abgelehnt() {
    let mock = start_mock_nntp(MockOptions::default()).await;
    let c = NntpConnection::open(opts(mock.port)).await.unwrap();
    let e = nntp_err(c.body("a@x>\r\nQUIT").await.unwrap_err());
    assert!(e.message.contains("Ungültige Message-ID"), "{}", e.message);
    assert!(matches!(c.body("<>").await, Err(Error::Nntp(_))));
    // Artikelfehler wie 430 (nächster Server bzw. FAILED), kein Verbindungsfehler
    let e = c.body("a b@x").await.unwrap_err();
    assert!(e.is_invalid_message_id() && e.is_article_error(), "{e}");
    let other: Error = nb_nntp::NntpError::new(0, "Verbindung getrennt").into();
    assert!(!other.is_invalid_message_id());
    assert!(c.connected());
    c.close();
    mock.close().await;
}

#[tokio::test]
async fn ende_zu_ende_yenc_release_ueber_mock_server_herunterladen_und_dekodieren() {
    let files = vec![("a.bin", random_bytes(250_000)), ("b.txt", ".punkt am anfang\r\n".repeat(500).into_bytes())];
    let (nzb_xml, arts) = make_test_release(&files, 70_000, false);
    let doc = parse_nzb(&nzb_xml).unwrap();
    assert_eq!(doc.files.len(), 2);
    let mock = start_mock_nntp(MockOptions { articles: arts, ..Default::default() }).await;
    let c = NntpConnection::open(opts(mock.port)).await.unwrap();
    for (fi, f) in doc.files.iter().enumerate() {
        let mut parts = Vec::new();
        for seg in &f.segments {
            let part = decode_yenc(&c.body(&seg.message_id).await.unwrap()).unwrap();
            assert_eq!(part.crc_ok, Some(true));
            assert_eq!(part.name, files[fi].0);
            parts.extend_from_slice(&part.data);
        }
        assert!(parts == files[fi].1, "{}", files[fi].0);
    }
    c.close();
    mock.close().await;
}

#[test]
fn obfuskierte_releases_subject_und_yenc_name_sind_hex() {
    let (nzb_xml, _) = make_test_release(&[("geheim.bin", random_bytes(1000))], 100_000, true);
    let doc = parse_nzb(&nzb_xml).unwrap();
    let s = &doc.files[0].subject;
    assert!(s.len() == 24 && s.chars().all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase()), "{s}");
    assert!(!nzb_xml.contains("geheim.bin"));
}

#[tokio::test]
async fn test_server_erfolg_falsches_passwort_nicht_erreichbarer_port_wirft_nie() {
    let mock = start_mock_nntp(MockOptions { username: Some("u".into()), password: Some("p".into()), ..Default::default() }).await;
    let port = mock.port;
    let ok = test_server(auth(port, "u", "p")).await;
    assert!(ok.ok, "{}", ok.message);
    assert!(ok.message.contains("erfolgreich"), "{}", ok.message);
    assert!(ok.message.contains("Anmeldung OK"));
    let bad = test_server(auth(port, "u", "x")).await;
    assert!(!bad.ok);
    assert!(bad.message.contains("Anmeldung fehlgeschlagen"), "{}", bad.message);
    mock.close().await;

    // Port nach dem Schließen: Verbindung abgelehnt
    let refused = test_server(NntpOptions { timeout_ms: Some(2000), ..opts(port) }).await;
    assert!(!refused.ok);
    assert!(!refused.message.is_empty());
    let nohost =
        test_server(NntpOptions { host: "gibt-es-nicht.invalid".into(), timeout_ms: Some(3000), ..opts(1) }).await;
    assert!(!nohost.ok);
    assert!(!nohost.message.is_empty());
    // JSON für die UI: camelCase
    let json = serde_json::to_value(&refused).unwrap();
    assert!(json.get("latencyMs").is_some());
}

// ---------- über die TS-Tests hinaus ----------

#[tokio::test]
async fn tls_selbstsigniert_mit_reject_unauthorized_false() {
    let mock = start_mock_nntp(MockOptions {
        articles: articles(&[("a@x", b".dot\r\nzeile\r\n")]),
        username: Some("u".into()),
        password: Some("p".into()),
        tls: true,
        ..Default::default()
    })
    .await;
    let o = NntpOptions { ssl: true, reject_unauthorized: false, ..auth(mock.port, "u", "p") };
    let c = NntpConnection::open(o.clone()).await.unwrap();
    assert_eq!(c.body("a@x").await.unwrap(), b".dot\r\nzeile\r\n");
    c.quit().await;
    let r = test_server(NntpOptions { host: "localhost".into(), ..o }).await;
    assert!(r.ok, "{}", r.message);
    mock.close().await;
}

#[tokio::test]
async fn tls_zertifikatspruefung_lehnt_selbstsigniertes_zertifikat_ab() {
    let mock = start_mock_nntp(MockOptions { tls: true, ..Default::default() }).await;
    let c = NntpConnection::new(NntpOptions { ssl: true, reject_unauthorized: true, host: "localhost".into(), ..opts(mock.port) });
    let e = nntp_err(c.connect().await.unwrap_err());
    assert!(e.message.contains("TLS-Zertifikat von localhost ungültig"), "{}", e.message);
    assert!(!c.connected());
    mock.close().await;
}

#[tokio::test]
async fn verbindungslimit_bei_anmeldung_wird_erkannt() {
    let mock = start_mock_nntp(MockOptions {
        username: Some("u".into()),
        password: Some("p".into()),
        max_connections: Some(1),
        limit_text: Some("482 Too many connections".into()),
        ..Default::default()
    })
    .await;
    let first = NntpConnection::open(auth(mock.port, "u", "p")).await.unwrap();
    let second = NntpConnection::new(auth(mock.port, "u", "p"));
    let e = nntp_err(second.connect().await.unwrap_err());
    assert_eq!(e.code, 482);
    assert!(e.limit);
    assert!(e.message.contains("Zu viele gleichzeitige Verbindungen"), "{}", e.message);
    assert_eq!(mock.stats.limit_rejects.load(Ordering::SeqCst), 1);
    first.close();
    mock.close().await;
}

#[tokio::test]
async fn ablehnung_bei_der_begruessung_ist_limit() {
    let mock = start_mock_nntp(MockOptions { greeting: Some("400 too busy".into()), ..Default::default() }).await;
    let c = NntpConnection::new(opts(mock.port));
    let e = nntp_err(c.connect().await.unwrap_err());
    assert_eq!(e.code, 400);
    assert!(e.limit);
    assert!(e.message.contains("Server hat die Verbindung nicht akzeptiert (400 too busy)"), "{}", e.message);
    mock.close().await;
}

#[tokio::test]
async fn code_480_ohne_benutzername() {
    let mock = start_mock_nntp(MockOptions {
        articles: articles(&[("a@x", b"x\r\n")]),
        username: Some("u".into()),
        password: Some("p".into()),
        ..Default::default()
    })
    .await;
    let c = NntpConnection::open(opts(mock.port)).await.unwrap();
    let e = nntp_err(c.body("a@x").await.unwrap_err());
    assert_eq!(e.code, 480);
    assert!(e.message.contains("kein Benutzername"), "{}", e.message);
    assert!(c.connected());
    c.close();
    mock.close().await;
}

#[tokio::test]
async fn close_bricht_laufenden_body_ab() {
    let mock =
        start_mock_nntp(MockOptions { articles: articles(&[("a@x", b"x\r\n")]), hang_on_body: true, ..Default::default() })
            .await;
    let c = Arc::new(NntpConnection::open(opts(mock.port)).await.unwrap());
    let c2 = c.clone();
    let h = tokio::spawn(async move { c2.body("a@x").await });
    tokio::time::sleep(Duration::from_millis(100)).await;
    let t0 = Instant::now();
    c.close();
    let e = nntp_err(h.await.unwrap().unwrap_err());
    assert!(t0.elapsed() < Duration::from_secs(2));
    assert_eq!(e.message, "Verbindung geschlossen");
    assert!(!c.connected());
    // Wiederverbinden nach close() ist möglich
    c.connect().await.unwrap();
    assert!(c.connected());
    c.close();
    mock.close().await;
}

#[tokio::test]
async fn grosser_artikel_mit_vielen_paketen() {
    let data = random_bytes(3_000_000);
    let (nzb_xml, arts) = make_test_release(&[("gross.bin", data.clone())], 750_000, false);
    let doc = parse_nzb(&nzb_xml).unwrap();
    let mock = start_mock_nntp(MockOptions { articles: arts, ..Default::default() }).await;
    let c = NntpConnection::open(opts(mock.port)).await.unwrap();
    let mut out = Vec::new();
    for seg in &doc.files[0].segments {
        let part = decode_yenc(&c.body(&seg.message_id).await.unwrap()).unwrap();
        assert_eq!(part.crc_ok, Some(true));
        out.extend_from_slice(&part.data);
    }
    assert!(out == data);
    c.close();
    mock.close().await;
}
