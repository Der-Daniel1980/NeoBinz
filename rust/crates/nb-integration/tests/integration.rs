//! Port von tests/integration.test.ts: Dateizuordnung und NZB-Monkey, ohne echte Registry (Fake-Runner).
use nb_integration::*;
use regex::Regex;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

fn opts() -> NzbMonkeyOptions {
    NzbMonkeyOptions { host: "127.0.0.1".into(), port: 6790, api_key: "abc123".into() }
}

fn re(p: &str) -> Regex {
    Regex::new(p).unwrap()
}

fn assert_match(text: &str, pattern: &str) {
    assert!(re(pattern).is_match(text), "Muster {pattern:?} passt nicht auf:\n{text}");
}

const SAMPLE: &str = "# NZB-Monkey Konfiguration
# Kommentar vorne

[GENERAL]
target = \"EXECUTE,NZBGET\" # alte Ziele
# debug = true
debug = false

[SABNZBD]
host = \"192.168.1.5\"
port = 8080 # Port
ssl = true
nzbkey = \"alt\"
# basepath = \"/sab\"

[NZBGET]
host = \"x\"
port = 6789
";

fn apply(text: &str, o: &NzbMonkeyOptions) -> String {
    apply_nzb_monkey_config(text, o, "\n")
}

// ---------------------------------------------------------------- applyNzbMonkeyConfig

#[test]
fn apply_aendert_werte_erhaelt_kommentare_und_fremde_abschnitte() {
    let out = apply(SAMPLE, &opts());
    assert_match(&out, r"^# NZB-Monkey Konfiguration\n# Kommentar vorne\n");
    assert_match(&out, "target = \"SABNZBD\" # alte Ziele\n");
    assert_match(&out, r"# debug = true\ndebug = false\n");
    assert_match(&out, r#"host = "127\.0\.0\.1"\n"#);
    assert_match(&out, r"port = 6790 # Port\n");
    assert_match(&out, r"ssl = false\n");
    assert_match(&out, "nzbkey = \"abc123\"\n");
    assert_match(&out, r#"# basepath = "/sab"\nbasepath = ""\naddpaused = false\n"#);
    assert_match(&out, r#"\[NZBGET\]\nhost = "x"\nport = 6789\n"#);
    let (g, s, n) = (out.find("[GENERAL]").unwrap(), out.find("[SABNZBD]").unwrap(), out.find("[NZBGET]").unwrap());
    assert!(g < s && s < n, "Reihenfolge der Abschnitte unverändert");
    assert_match(&out, r"addpaused = false\n\n\[NZBGET\]");
}

#[test]
fn apply_ist_idempotent() {
    let once = apply(SAMPLE, &opts());
    assert_eq!(apply(&once, &opts()), once);
}

#[test]
fn apply_erhaelt_crlf_und_bom() {
    let crlf = "\u{feff}[GENERAL]\r\ntarget = \"X\"\r\n";
    let out = apply(crlf, &opts());
    assert!(out.starts_with("\u{feff}[GENERAL]\r\n"));
    let body = &out['\u{feff}'.len_utf8()..];
    let bytes = body.as_bytes();
    for (i, b) in bytes.iter().enumerate() {
        if *b == b'\n' {
            assert!(i > 0 && bytes[i - 1] == b'\r', "keine nackten LF in CRLF-Datei");
        }
    }
    assert_match(&out, "target = \"SABNZBD\"\r\n");
    assert_match(&out, r"\[SABNZBD\]\r\n");
}

#[test]
fn apply_legt_fehlende_abschnitte_an_und_maskiert_den_schluessel() {
    let out = apply("[OTHER]\nx = 1\n", &NzbMonkeyOptions { host: "0.0.0.0".into(), port: 1, api_key: "a\"b\\c".into() });
    assert_match(&out, r#"^\[OTHER\]\nx = 1\n\n\[GENERAL\]\ntarget = "SABNZBD"\n\n\[SABNZBD\]\n"#);
    assert_match(&out, r#"host = "127\.0\.0\.1""#);
    assert!(out.contains(r#"nzbkey = "a\"b\\c""#), "{out}");
}

#[test]
fn apply_abschnittsnamen_unabhaengig_von_schreibweise() {
    let out = apply("[general]\nTarget = \"A\"\n[sabnzbd]\nHOST = \"h\"\n", &opts());
    assert!(out.contains("Target = \"SABNZBD\""));
    assert!(out.contains("HOST = \"127.0.0.1\""));
    assert_eq!(re(r"(?i)\[sabnzbd\]").find_iter(&out).count(), 1);
}

#[test]
fn apply_leerer_text_nutzt_standard_zeilenende() {
    let out = apply_nzb_monkey_config("", &opts(), "\r\n");
    assert!(out.starts_with("[GENERAL]\r\ntarget = \"SABNZBD\"\r\n\r\n[SABNZBD]\r\n"), "{out:?}");
}

// ---------------------------------------------------------------- configureNzbMonkey

#[tokio::test]
async fn configure_aendert_datei_legt_bak_an_und_erhaelt_originalsicherung() {
    let dir = tempfile::tempdir().unwrap();
    let p = dir.path().join("config.txt");
    std::fs::write(&p, SAMPLE).unwrap();
    let bak = PathBuf::from(format!("{}.bak", p.display()));
    let msg = configure_nzb_monkey(&p, &opts()).await;
    assert!(msg.contains("konfiguriert"), "{msg}");
    assert_eq!(std::fs::read_to_string(&bak).unwrap(), SAMPLE);
    assert!(std::fs::read_to_string(&p).unwrap().contains("target = \"SABNZBD\""));
    let neu = NzbMonkeyOptions { api_key: "neu".into(), ..opts() };
    let msg2 = configure_nzb_monkey(&p, &neu).await;
    assert!(msg2.contains("bleibt erhalten"), "{msg2}");
    assert_eq!(std::fs::read_to_string(&bak).unwrap(), SAMPLE);
    assert!(std::fs::read_to_string(&p).unwrap().contains("nzbkey = \"neu\""));
    assert!(configure_nzb_monkey(&p, &neu).await.contains("bereits"));
}

#[tokio::test]
async fn configure_legt_fehlende_datei_samt_ordner_an() {
    let dir = tempfile::tempdir().unwrap();
    let p = dir.path().join("neu").join("ordner").join("nzb-monkey-go.conf");
    let msg = configure_nzb_monkey(&p, &opts()).await;
    assert!(msg.contains("neu angelegt"), "{msg}");
    let t = std::fs::read_to_string(&p).unwrap();
    assert_match(&t, r#"\[GENERAL\]\r?\ntarget = "SABNZBD""#);
    assert!(t.contains("[SABNZBD]"));
    for k in ["host = \"127.0.0.1\"", "port = 6790", "ssl = false", "nzbkey = \"abc123\"", "basepath = \"\"", "addpaused = false"] {
        assert!(t.contains(k), "{k}");
    }
    if cfg!(windows) {
        assert!(t.contains("\r\n"), "Windows: CRLF");
    }
    assert!(!PathBuf::from(format!("{}.bak", p.display())).exists());
}

#[tokio::test]
async fn configure_gibt_fehler_als_meldung_zurueck() {
    let dir = tempfile::tempdir().unwrap();
    let msg = configure_nzb_monkey(dir.path(), &opts()).await; // ein Ordner, keine Datei
    assert!(msg.contains("fehlgeschlagen"), "{msg}");
}

// ---------------------------------------------------------------- findNzbMonkeyConfig

fn env_of(platform: &str, home: &Path, vars: &[(&str, &Path)], run: Option<RunFn>) -> IntegrationEnv {
    IntegrationEnv {
        platform: Some(platform.into()),
        home: Some(home.to_path_buf()),
        run,
        env: Some(vars.iter().map(|(k, v)| (k.to_string(), v.to_string_lossy().into_owned())).collect::<HashMap<_, _>>()),
    }
}

#[tokio::test]
async fn find_linux_config_unter_home() {
    let home = tempfile::tempdir().unwrap();
    let h = home.path();
    assert_eq!(find_nzb_monkey_config(&env_of("linux", h, &[], None)).await, None);
    std::fs::create_dir(h.join(".config")).unwrap();
    std::fs::write(h.join(".config").join("nzb-monkey-go.conf"), "").unwrap();
    assert_eq!(find_nzb_monkey_config(&env_of("linux", h, &[], None)).await, Some(h.join(".config").join("nzb-monkey-go.conf")));
    // XDG_CONFIG_HOME hat Vorrang
    let xdg = h.join("xdg");
    std::fs::create_dir(&xdg).unwrap();
    std::fs::write(xdg.join("nzb-monkey-go.conf"), "").unwrap();
    assert_eq!(
        find_nzb_monkey_config(&env_of("linux", h, &[("XDG_CONFIG_HOME", &xdg)], None)).await,
        Some(xdg.join("nzb-monkey-go.conf"))
    );
}

#[tokio::test]
async fn find_windows_sucht_in_localappdata_downloads_und_where() {
    let home_dir = tempfile::tempdir().unwrap();
    let home = home_dir.path();
    let local = home.join("Local");
    let no_where = run_fn(|_, _| async { RunOutput { code: Some(1), output: String::new() } });
    let env = env_of("win32", home, &[("LOCALAPPDATA", &local), ("USERPROFILE", home)], Some(no_where.clone()));
    assert_eq!(find_nzb_monkey_config(&env).await, None);
    let dl = home.join("Downloads").join("nzb-monkey-go_1.2");
    std::fs::create_dir_all(&dl).unwrap();
    std::fs::write(dl.join("nzb-monkey-go.exe"), "").unwrap();
    // nur exe: künftiger Konfigurationspfad
    assert_eq!(find_nzb_monkey_config(&env).await, Some(dl.join("config.txt")));
    // vorhandene Konfiguration an anderer Stelle hat Vorrang
    let prog = local.join("Programs").join("nzb-monkey-go");
    std::fs::create_dir_all(&prog).unwrap();
    std::fs::write(prog.join("config.txt"), "").unwrap();
    assert_eq!(find_nzb_monkey_config(&env).await, Some(prog.join("config.txt")));
    // where
    let other = home.join("irgendwo");
    std::fs::create_dir(&other).unwrap();
    std::fs::write(other.join("config.txt"), "").unwrap();
    let exe_line = format!("{}\r\n", other.join("nzb-monkey-go.exe").display());
    let run2 = run_fn(move |_, _| {
        let out = exe_line.clone();
        async move { RunOutput { code: Some(0), output: out } }
    });
    let (h2, u2) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
    let env2 = env_of("win32", h2.path(), &[("USERPROFILE", u2.path())], Some(run2));
    assert_eq!(find_nzb_monkey_config(&env2).await, Some(other.join("config.txt")));
}

// ---------------------------------------------------------------- Dateizuordnung

fn launcher() -> Launcher {
    Launcher { command: "/opt/neo binz/node".into(), args: vec!["/opt/neo binz/src/main.ts".into(), "--open".into()] }
}

#[test]
fn desktop_datei() {
    let d = build_desktop_file(&launcher());
    assert!(d.starts_with("[Desktop Entry]\n"));
    assert!(d.contains("\nExec=\"/opt/neo binz/node\" \"/opt/neo binz/src/main.ts\" --open %f\n"), "{d}");
    assert!(d.contains("\nMimeType=application/x-nzb;\n"));
    assert!(d.contains("\nTerminal=false\n"));
    assert!(d.contains("\nType=Application\n"));
    assert!(build_desktop_file(&Launcher { command: "/usr/bin/neobinz".into(), args: vec![] }).contains("\nExec=/usr/bin/neobinz %f\n"));
    assert!(build_desktop_file(&Launcher { command: "/x".into(), args: vec!["100%".into()] }).contains("Exec=/x 100%% %f"));
    assert!(build_desktop_file(&Launcher { command: "/a$b".into(), args: vec![] }).contains("Exec=\"/a\\$b\" %f"));
}

#[test]
fn mime_xml() {
    let x = build_mime_xml();
    assert!(x.contains("type=\"application/x-nzb\""));
    assert!(x.contains("<glob pattern=\"*.nzb\"/>"));
}

#[test]
fn windows_registrierungsbefehle() {
    let l = Launcher { command: "C:\\Program Files\\nodejs\\node.exe".into(), args: vec!["C:\\Neo Binz\\src\\main.ts".into()] };
    assert_eq!(build_windows_command_line(&l), "\"C:\\Program Files\\nodejs\\node.exe\" \"C:\\Neo Binz\\src\\main.ts\" \"%1\"");
    let cmds = build_windows_registry_commands(&l);
    assert_eq!(cmds[0], ["add", "HKCU\\Software\\Classes\\.nzb", "/ve", "/d", "NeoBinz.nzb", "/f"]);
    assert!(cmds.iter().any(|c| c[1] == "HKCU\\Software\\Classes\\NeoBinz.nzb" && c[4] == "NZB-Datei"));
    let open = cmds.iter().find(|c| c[1].ends_with("shell\\open\\command")).unwrap();
    assert_eq!(open[4], build_windows_command_line(&l));
    assert!(cmds.iter().all(|c| c[0] == "add" && c.last().unwrap() == "/f" && c[1].starts_with("HKCU\\")), "nur HKCU");
    // Rust-Ausgabe: nur die exe ohne Argumente
    let exe = Launcher { command: "C:\\Program Files\\NeoBinz\\neobinz.exe".into(), args: vec![] };
    assert_eq!(build_windows_command_line(&exe), "\"C:\\Program Files\\NeoBinz\\neobinz.exe\" \"%1\"");
    assert!(Launcher::current().args.is_empty());
}

#[tokio::test]
async fn register_windows_ruft_reg_exe_pro_eintrag_auf() {
    type Calls = Arc<Mutex<Vec<(String, Vec<String>)>>>;
    let calls: Calls = Arc::default();
    let c2 = calls.clone();
    let run = run_fn(move |c, a| {
        c2.lock().unwrap().push((c, a));
        async { RunOutput { code: Some(0), output: String::new() } }
    });
    let env = IntegrationEnv { platform: Some("win32".into()), run: Some(run), ..Default::default() };
    let msg = register_nzb_handler(&Launcher { command: "node".into(), args: vec!["m.ts".into()] }, &env).await;
    let calls = calls.lock().unwrap().clone();
    assert_eq!(calls.len(), 5);
    assert!(calls.iter().all(|(c, _)| c == "reg.exe"));
    assert!(msg.contains("NeoBinz"));
    let fail_run = run_fn(|_, _| async { RunOutput { code: Some(1), output: "Zugriff verweigert".into() } });
    let env = IntegrationEnv { platform: Some("win32".into()), run: Some(fail_run), ..Default::default() };
    let fail = register_nzb_handler(&Launcher { command: "node".into(), args: vec![] }, &env).await;
    assert!(fail.contains("fehlgeschlagen"), "{fail}");
    assert!(fail.contains("Zugriff verweigert"));
}

#[tokio::test]
async fn register_linux_schreibt_nur_ins_uebergebene_home() {
    let home = tempfile::tempdir().unwrap();
    let calls: Arc<Mutex<Vec<String>>> = Arc::default();
    let c2 = calls.clone();
    let run = run_fn(move |c, a| {
        c2.lock().unwrap().push(std::iter::once(c).chain(a).collect::<Vec<_>>().join(" "));
        async { RunOutput { code: Some(0), output: String::new() } }
    });
    let env = IntegrationEnv { platform: Some("linux".into()), home: Some(home.path().into()), run: Some(run), env: None };
    let msg = register_nzb_handler(&launcher(), &env).await;
    assert!(msg.contains("geöffnet"), "{msg}");
    let share = home.path().join(".local").join("share");
    let desktop = share.join("applications").join("neobinz.desktop");
    assert!(std::fs::read_to_string(&desktop).unwrap().contains("MimeType=application/x-nzb;"));
    assert!(std::fs::read_to_string(share.join("mime").join("packages").join("neobinz-nzb.xml")).unwrap().contains("x-nzb"));
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(std::fs::metadata(&desktop).unwrap().permissions().mode() & 0o100, 0o100, "ausführbar");
    }
    let calls = calls.lock().unwrap().clone();
    assert!(calls.iter().any(|c| c.starts_with("update-mime-database ")));
    assert!(calls.contains(&"xdg-mime default neobinz.desktop application/x-nzb".to_string()));
}

#[tokio::test]
async fn fehlende_linux_tools_liefern_klare_meldung() {
    let home = tempfile::tempdir().unwrap();
    let run = run_fn(|_, _| async { RunOutput { code: None, output: "ENOENT".into() } });
    let env = IntegrationEnv { platform: Some("linux".into()), home: Some(home.path().into()), run: Some(run), env: None };
    let msg = register_nzb_handler(&launcher(), &env).await;
    assert!(msg.contains("xdg-mime") || msg.contains("xdg-utils"), "{msg}");
    let other = register_nzb_handler(&launcher(), &IntegrationEnv { platform: Some("freebsd".into()), ..Default::default() }).await;
    assert!(other.contains("nicht unterstützt"), "{other}");
}

// ---------------------------------------------------------------- mitgelieferter NZB-Monkey

/// Beim Bauen in WSL ist CARGO_MANIFEST_DIR ein /mnt/c/…-Pfad; das Windows-Testprogramm braucht C:\….
fn windows_path(p: &str) -> String {
    if cfg!(windows) {
        let b = p.as_bytes();
        if p.starts_with("/mnt/") && b.len() > 6 && b[5].is_ascii_alphabetic() && (b.len() == 6 || b[6] == b'/') {
            return format!("{}:{}", (b[5] as char).to_ascii_uppercase(), p[6..].replace('/', "\\"));
        }
    }
    p.to_string()
}

#[tokio::test]
async fn bundled_legt_config_aus_vorlage_an_und_richtet_sabnzbd_ziel_ein() {
    let template_path = Path::new(&windows_path(env!("CARGO_MANIFEST_DIR")))
        .join("..")
        .join("..")
        .join("..")
        .join("build")
        .join("windows")
        .join("nzbmonkey")
        .join("config.default.txt");
    let Ok(template) = std::fs::read_to_string(&template_path) else {
        eprintln!("übersprungen: Vorlage fehlt ({})", template_path.display());
        return;
    };
    let root = tempfile::tempdir().unwrap();
    let r = root.path();
    let exe = if cfg!(windows) { "nzb-monkey-go.exe" } else { "nzb-monkey-go" };
    let o = opts();
    assert_eq!(ensure_bundled_nzb_monkey(r, &o).await.unwrap(), BundledStatus::Missing);
    std::fs::create_dir(r.join("nzbmonkey")).unwrap();
    std::fs::write(r.join("nzbmonkey").join(exe), "").unwrap();
    std::fs::write(r.join("nzbmonkey").join("config.default.txt"), template).unwrap();
    assert_eq!(ensure_bundled_nzb_monkey(r, &o).await.unwrap(), BundledStatus::Updated);
    let cfg = std::fs::read_to_string(r.join("nzbmonkey").join("config.txt")).unwrap();
    assert_match(&cfg, r#"\[GENERAL\][\s\S]*?target = "SABNZBD""#);
    assert_match(&cfg, r#"\[SABNZBD\][\s\S]*?port = 6790[\s\S]*?nzbkey = "abc123""#);
    assert!(cfg.contains("[DIRECTSEARCH]"), "übrige Abschnitte der Vorlage bleiben erhalten");
    assert_eq!(re(r"(?m)^target\s*=").find_iter(&cfg).count(), 1, "kein doppelter Schlüssel");
    assert_eq!(ensure_bundled_nzb_monkey(r, &o).await.unwrap(), BundledStatus::Same);
    let o7 = NzbMonkeyOptions { port: 7000, ..o };
    assert_eq!(ensure_bundled_nzb_monkey(r, &o7).await.unwrap(), BundledStatus::Updated);
    assert!(std::fs::read_to_string(r.join("nzbmonkey").join("config.txt")).unwrap().contains("port = 7000"));
    assert_eq!(BundledStatus::Updated.as_str(), "updated");
    assert_eq!(bundled_nzb_monkey(r).config, r.join("nzbmonkey").join("config.txt"));
}
