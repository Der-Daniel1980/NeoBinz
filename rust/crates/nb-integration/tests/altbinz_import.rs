//! Port von tests/altbinz-import.test.ts (servers.abz wird wie dort im Test gebaut).
use nb_core::config::{default_config, normalize_server};
use nb_integration::*;
use serde_json::json;

fn lp(s: &str) -> Vec<u8> {
    // latin1
    let bytes: Vec<u8> = s.chars().map(|c| c as u32 as u8).collect();
    let mut out = (bytes.len() as u32).to_le_bytes().to_vec();
    out.extend(bytes);
    out
}

fn servers_abz(list: &[[&str; 6]]) -> Vec<u8> {
    let mut out = b"Ver".to_vec();
    out.extend([6, list.len() as u8, 0, 0, 0, 1]);
    for [name, host, port, conns, user, pass] in list {
        out.extend(lp(name));
        out.extend(lp(host));
        out.extend(lp(port));
        out.extend(lp(conns));
        out.push(1);
        out.extend(lp(user));
        out.extend(lp(pass));
        out.extend([1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
    }
    out
}

#[test]
fn servers_abz_server_ohne_passwort() {
    let x = "X".repeat(28);
    let y = "Y".repeat(32);
    let buf = servers_abz(&[
        ["Haupt", "news.example.com", "563", "50", "alice", &x],
        ["Block", "block.example.eu", "443", "20", "bob", &y],
    ]);
    let s = parse_servers_abz(&buf);
    assert_eq!(s.len(), 2);
    assert_eq!(
        s[0],
        AltBinzServer { name: "Haupt".into(), host: "news.example.com".into(), port: 563, connections: 50, username: "alice".into() }
    );
    assert_eq!(s[1].host, "block.example.eu");
    assert!(!serde_json::to_string(&s).unwrap().contains("XXXX"), "Passwort nie übernommen");
}

#[test]
fn servers_abz_muell_wird_nicht_als_server_erkannt() {
    assert_eq!(parse_servers_abz(b"Ver\x06\x00\x00\x00\x00 kaputt"), vec![]);
    assert_eq!(parse_servers_abz(b""), vec![]);
    assert_eq!(parse_servers_abz(&[0xff; 7]), vec![]);
    // abgeschnittene Datei: kein Absturz, nichts Halbes
    let full = servers_abz(&[["Haupt", "news.example.com", "563", "50", "alice", "geheim"]]);
    for cut in 0..full.len() {
        let _ = parse_servers_abz(&full[..cut]);
    }
}

#[test]
fn ini_parser() {
    let ini = parse_ini("[A]\r\nx=1\r\n; Kommentar\r\n[B]\r\ny=C:\\Pfad mit = Zeichen\r\n");
    assert_eq!(ini.get("A", "x"), Some("1"));
    assert_eq!(ini.get("B", "y"), Some("C:\\Pfad mit = Zeichen"));
    assert_eq!(ini.get("A", "y"), None);
}

#[tokio::test]
async fn import_ordner_nachbearbeitung_server() {
    let dir = tempfile::tempdir().unwrap();
    let ini = [
        "[Basic]",
        "DownloadDir=E:\\DL",
        "NZBDir=C:\\nzb",
        "MonitorFolderForNZBfiles=1",
        "TempDir=C:\\Temp",
        "[Unrar]",
        "AutoUnrar=1",
        "RemoveLevel1Dir=1",
        "DeleteUnraredFiles=0",
        "UnrarToDifferentDir=1",
        "UnrarDifferentDir=F:\\Fertig",
        "[PAR2]",
        "PAR2checking=1",
        "PAR2Repairing=1",
        "CleanupAfterPAR2Repairing=1",
        "",
    ]
    .join("\r\n");
    std::fs::write(dir.path().join("config.abz"), ini).unwrap();
    std::fs::write(
        dir.path().join("servers.abz"),
        servers_abz(&[["Haupt", "news.example.com", "563", "50", "alice", "geheim-verschluesselt"]]),
    )
    .unwrap();
    let mut base = default_config();
    base.servers = vec![normalize_server(&json!({ "name": "schon da", "host": "other.example.org" }))];
    let r = import_alt_binz(&base, dir.path()).await.unwrap();
    assert!(r.found);
    assert_eq!(r.config.download_dir, "E:\\DL");
    assert_eq!(r.config.complete_dir, "F:\\Fertig");
    assert_eq!(r.config.watch_dir, "C:\\nzb");
    assert!(r.config.post.strip_root_folder);
    assert!(!r.config.post.delete_archives);
    assert_eq!(r.config.servers.len(), 2);
    let s = &r.config.servers[1];
    assert!(s.ssl);
    assert_eq!(s.password, "");
    assert_eq!(s.username, "alice");
    assert_eq!(s.connections, 50);
    assert_eq!(s.port, 563);
    assert!(r.summary.contains(&"Download-Ordner: E:\\DL".to_string()));
    assert!(r.summary.iter().any(|l| l == "Server übernommen: Haupt (news.example.com:563, SSL, 50 Verbindungen) – Passwort bitte selbst eintragen"));
    assert!(!serde_json::to_string(&r).unwrap().contains("geheim-verschluesselt"));
    // erneuter Import fügt den Server nicht doppelt hinzu
    let r2 = import_alt_binz(&r.config, dir.path()).await.unwrap();
    assert_eq!(r2.config.servers.len(), 2);
    assert!(r2.summary.iter().any(|l| l.contains("ist schon eingetragen – übersprungen")));
}

#[tokio::test]
async fn import_nichts_vorhanden() {
    let dir = tempfile::tempdir().unwrap();
    let r = import_alt_binz(&default_config(), &dir.path().join("gibt-es-nicht")).await.unwrap();
    assert!(!r.found);
    assert_eq!(r.summary, ["Keine Alt.Binz-Einstellungen gefunden."]);
}

#[test]
fn alt_binz_dir_aus_localappdata() {
    let p = alt_binz_dir_from(Some("X:\\Local"));
    assert!(p.ends_with(std::path::Path::new("Alt.Binz").join("misc")));
    assert!(p.starts_with("X:\\Local"));
    assert!(alt_binz_dir_from(None).ends_with(std::path::Path::new("AppData").join("Local").join("Alt.Binz").join("misc")));
}
