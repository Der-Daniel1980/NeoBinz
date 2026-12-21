//! Tests mit Fake-Werkzeugen (Port der Fake-7z-Tests aus tests/postprocess.test.ts).
//!
//! Das TS-Original schleust ein Node-Skript als „7z“ ein. Hier startet sich das Testprogramm selbst
//! als Fake-Werkzeug: Ist `NB_FAKE_TOOL` gesetzt, verhält es sich wie 7z (bzw. wie ein Skript) und
//! beendet sich. Deshalb läuft diese Datei ohne libtest (eigener `main`), auch unter Windows, wo das
//! Testprogramm vor dem Start in einen anderen Ordner kopiert wird.
mod common;

use std::fs;
use std::future::Future;
use std::io::Write;
use std::panic::AssertUnwindSafe;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::sync::Arc;
use std::time::{Duration, Instant};

use common::*;
use nb_core::{FoundTools, PostStage};
use nb_post::*;

// ------------------------------------------------------------ Fake-Werkzeuge

/// Fake "7z": Archivinhalt ist JSON {password?, warn?, sleep?, files:{name:inhalt}}.
fn fake7z(a: &[String]) -> i32 {
    let out = a.iter().find(|x| x.starts_with("-o")).map(|x| x[2..].to_string()).unwrap_or_else(|| ".".into());
    let pw = a.iter().find(|x| x.starts_with("-p")).map(|x| x[2..].to_string()).unwrap_or_else(|| "-".into());
    let file = a.iter().position(|x| x == "--").and_then(|i| a.get(i + 1)).cloned().unwrap_or_default();
    println!("Fake7z args: {}", a.join(" "));
    if let Some(log) = std::env::var_os("FAKE_THREADS_LOG")
        && let Ok(mut f) = fs::OpenOptions::new().create(true).append(true).open(log)
    {
        let _ = writeln!(f, "{}", a.join(" "));
    }
    let spec: serde_json::Value = match fs::read_to_string(&file).ok().and_then(|s| serde_json::from_str(&s).ok()) {
        Some(v) => v,
        None => {
            println!("ERROR: Cannot open file as archive");
            return 2;
        }
    };
    if let Some(p) = spec.get("password").and_then(|p| p.as_str())
        && p != pw
    {
        println!("ERROR: Wrong password : x");
        return 2;
    }
    if let Some(secs) = spec.get("sleep").and_then(|s| s.as_u64()) {
        let _ = std::io::stdout().flush();
        std::thread::sleep(Duration::from_secs(secs));
    }
    if let Some(files) = spec.get("files").and_then(|f| f.as_object()) {
        for (name, content) in files {
            let p = Path::new(&out).join(name);
            if let Some(parent) = p.parent() {
                let _ = fs::create_dir_all(parent);
            }
            let _ = fs::write(&p, content.as_str().unwrap_or(""));
        }
    }
    for i in 0..=4 {
        print!("\u{8}\u{8}\u{8}\u{8}{:3}%", i * 25);
    }
    println!();
    if spec.get("warn").and_then(|w| w.as_bool()) == Some(true) { 1 } else { 0 }
}

fn fake_main(a: &[String]) -> i32 {
    match a.first().map(String::as_str) {
        Some("--script") => {
            let Some(marker) = a.get(1) else { return 9 };
            match fs::write(marker, a[2..].join("|")) {
                Ok(()) => 0,
                Err(_) => 8,
            }
        }
        Some("--exit3") => {
            println!("hallo");
            eprintln!("fehler");
            3
        }
        Some("--sleep") => {
            println!("schlafe");
            let _ = std::io::stdout().flush();
            std::thread::sleep(Duration::from_secs(30));
            0
        }
        Some("--many") => {
            let n: usize = a.get(1).and_then(|s| s.parse().ok()).unwrap_or(0);
            for i in 0..n {
                println!("Zeile {i}");
            }
            println!("  50%");
            0
        }
        _ => fake7z(a),
    }
}

fn me() -> String {
    s(&std::env::current_exe().unwrap())
}

fn fake_tools() -> FoundTools {
    FoundTools { par2: None, seven_zip: Some(me()), unrar: None }
}

fn json(v: serde_json::Value) -> Vec<u8> {
    v.to_string().into_bytes()
}

fn args_log() -> PathBuf {
    PathBuf::from(std::env::var_os("FAKE_THREADS_LOG").unwrap())
}

// ------------------------------------------------------------ Tests

async fn run_tool_sammelt_ausgabe_und_exitcode() {
    let rec = Rec::default();
    let l = rec.logs.clone();
    let log: LogFn = Arc::new(move |m| l.lock().unwrap().push(m.to_string()));
    let r = run_tool(&me(), &["--exit3".to_string()], RunOpts { log: Some(log), label: Some("t".into()), ..Default::default() }).await;
    assert_eq!(r.code, Some(3));
    assert!(r.error.is_none());
    assert!(r.output.contains("hallo") && r.output.contains("fehler"));
    let logs = rec.logs();
    assert!(logs.contains(&"[t] hallo".to_string()) && logs.contains(&"[t] fehler".to_string()), "{logs:?}");
}

async fn run_tool_begrenzt_protokollzeilen_und_filtert_fortschritt() {
    let rec = Rec::default();
    let l = rec.logs.clone();
    let log: LogFn = Arc::new(move |m| l.lock().unwrap().push(m.to_string()));
    let chunks = Arc::new(std::sync::Mutex::new(String::new()));
    let c2 = chunks.clone();
    let opts = RunOpts {
        log: Some(log),
        label: Some("x".into()),
        on_output: Some(Box::new(move |c| c2.lock().unwrap().push_str(c))),
        ..Default::default()
    };
    let r = run_tool(&me(), &["--many".to_string(), "450".to_string()], opts).await;
    assert_eq!(r.code, Some(0));
    let logs = rec.logs();
    assert_eq!(logs.len(), 401, "400 Zeilen + Hinweis");
    assert_eq!(logs[0], "[x] Zeile 0");
    assert_eq!(logs[400], "[x] … 50 weitere Zeilen unterdrückt");
    assert!(!logs.iter().any(|l| l.contains("50%")));
    assert_eq!(*chunks.lock().unwrap(), r.output);
}

async fn run_tool_beendet_prozess_bei_abbruch() {
    let cancel = CancelFlag::new();
    let c2 = cancel.clone();
    tokio::spawn(async move {
        tokio::time::sleep(Duration::from_millis(500)).await;
        c2.cancel();
    });
    let t = Instant::now();
    let r = run_tool(&me(), &["--sleep".to_string()], RunOpts { cancel: Some(cancel.clone()), ..Default::default() }).await;
    assert!(t.elapsed() < Duration::from_secs(10), "Abbruch dauerte {:?}", t.elapsed());
    assert_eq!(r.error.as_deref(), Some("abgebrochen"));
    // schon abgebrochen → startet gar nicht
    let r = run_tool(&me(), &["--exit3".to_string()], RunOpts { cancel: Some(cancel), ..Default::default() }).await;
    assert_eq!(r.error.as_deref(), Some("abgebrochen"));
    assert!(r.output.is_empty());
}

async fn fuehrt_skript_mit_dir_name_status_aus_ohne_shell() {
    let root = tempfile::tempdir().unwrap();
    let marker = root.path().join("marker.txt");
    let (_r, j) = job(&[("a.bin", b"x")]);
    let cfg = nb_core::PostConfig {
        script: format!("\"{}\" --script \"{}\" \"{{dir}}\" {{name}} {{status}}", me(), s(&marker)),
        ..base_cfg()
    };
    let rec = Rec::default();
    let r = run_post_process(&j, &cfg, &FoundTools::default(), rec.hooks()).await;
    assert!(r.ok, "{}", r.message);
    assert_eq!(fs::read_to_string(&marker).unwrap(), format!("{}|Testjob|ok", j.target_dir));
    assert_eq!(rec.stages().last(), Some(&PostStage::Script));
}

async fn skript_fehler_landen_in_der_meldung() {
    let (_r, j) = job(&[("a.bin", b"x")]);
    let cfg = nb_core::PostConfig { script: format!("\"{}\" --exit3", me()), ..base_cfg() };
    let r = run_post_process(&j, &cfg, &FoundTools::default(), PostHooks::new()).await;
    assert!(r.ok);
    assert!(r.message.ends_with(" (Skript endete mit Code 3)"), "{}", r.message);
    let (_r, j) = job(&[("a.bin", b"x")]);
    let cfg = nb_core::PostConfig { script: "gibt-es-nicht-xyz-skript".into(), ..base_cfg() };
    let r = run_post_process(&j, &cfg, &FoundTools::default(), PostHooks::new()).await;
    assert!(r.ok);
    assert!(r.message.contains("(Skript nicht startbar: "), "{}", r.message);
}

async fn fuehrt_cmd_skript_unter_windows_aus() {
    if !cfg!(windows) {
        return;
    }
    let root = tempfile::tempdir().unwrap();
    let script = root.path().join("s.cmd");
    fs::write(&script, "@echo off\r\necho %~2 %~3> \"%~dp0marker.txt\"\r\n").unwrap();
    let (_r, j) = job(&[("a.bin", b"x")]);
    let cfg = nb_core::PostConfig { script: format!("\"{}\" \"{{dir}}\" {{name}} {{status}}", s(&script)), ..base_cfg() };
    let r = run_post_process(&j, &cfg, &FoundTools::default(), PostHooks::new()).await;
    assert!(r.ok, "{}", r.message);
    assert_eq!(fs::read_to_string(root.path().join("marker.txt")).unwrap().trim(), "Testjob ok");
}

async fn entpackt_raeumt_auf_entfernt_wurzelordner() {
    let archive = json(serde_json::json!({ "files": { "Wurzel/film.mkv": "video", "Wurzel/sub/info.txt": "i" } }));
    let (_r, j) = job(&[("rel.part01.rar", &archive), ("rel.part02.rar", b"rest"), ("rel.par2", b"x"), ("rel.nfo", b"n")]);
    let rec = Rec::default();
    let r = run_post_process(&j, &base_cfg(), &fake_tools(), rec.hooks()).await;
    assert!(r.ok, "{}", r.message);
    assert_eq!(r.extracted, vec!["rel.part01.rar"]);
    assert_eq!(r.final_dir, j.target_dir);
    // lose Dateien (nfo) kommen wie im Zweig ohne Archive mit ins Ziel
    assert_eq!(names(&j.target_dir), vec!["film.mkv", "rel.nfo", "sub"]);
    // Archive + par2 weg, leerer Download-Ordner entfernt
    assert!(names(&j.dir).is_empty(), "{:?}", names(&j.dir));
    assert!(!r.par2_verified, "ohne par2-Werkzeug keine Bestätigung");
    assert!(rec.stages().contains(&PostStage::Extract));
    assert!(rec.logs().iter().any(|l| l == "Entpacke rel.part01.rar …"));
    // Fortschritt aus der 7z-Ausgabe (-bsp1)
    let ex: Vec<f64> = rec.progress().iter().filter(|p| p.stage == Some(PostStage::Extract)).filter_map(|p| p.percent).collect();
    assert!(ex.contains(&0.0) && ex.contains(&100.0), "{ex:?}");
    assert!(r.message.starts_with("Fertig: "), "{}", r.message);
}

async fn behaelt_wurzelordner_und_archive_wenn_ausgeschaltet() {
    let (_r, j) = job(&[("a.rar", &json(serde_json::json!({ "files": { "Wurzel/f.txt": "x" } }))), ("a.r00", b"x")]);
    let cfg = nb_core::PostConfig { strip_root_folder: false, delete_archives: false, ..base_cfg() };
    let r = run_post_process(&j, &cfg, &fake_tools(), PostHooks::new()).await;
    assert!(r.ok, "{}", r.message);
    assert_eq!(names(&j.target_dir), vec!["Wurzel"]);
    assert_eq!(names(&j.dir), vec!["a.r00", "a.rar"]);
}

async fn entpackt_verschachtelte_archive_und_loescht_das_innere() {
    let inner = serde_json::json!({ "files": { "echt.txt": "inhalt" } }).to_string();
    let outer = json(serde_json::json!({ "files": { "inner.7z": inner, "beilage.txt": "b" } }));
    let (_r, j) = job(&[("outer.rar", &outer)]);
    let r = run_post_process(&j, &base_cfg(), &fake_tools(), PostHooks::new()).await;
    assert!(r.ok, "{}", r.message);
    assert_eq!(r.extracted, vec!["outer.rar", "inner.7z"]);
    assert_eq!(names(&j.target_dir), vec!["beilage.txt", "echt.txt"]);
}

async fn uebergibt_passwort_bzw_p_minus_und_mmt() {
    let log = args_log();
    let _ = fs::remove_file(&log);
    let enc = json(serde_json::json!({ "password": "geheim", "files": { "a.txt": "x" } }));
    let (_r, mut j) = job(&[("z.7z", &enc)]);
    j.password = Some("geheim".into());
    let r = run_post_process(&j, &base_cfg(), &fake_tools(), PostHooks::new()).await;
    assert!(r.ok, "{}", r.message);
    let args = fs::read_to_string(&log).unwrap();
    assert!(args.contains("-mmt=on"), "{args}");
    assert!(args.contains("-pgeheim"), "{args}");
    let (_r2, j2) = job(&[("y.7z", &json(serde_json::json!({ "files": { "b.txt": "x" } })))]);
    run_post_process(&j2, &base_cfg(), &fake_tools(), PostHooks::new()).await;
    assert!(fs::read_to_string(&log).unwrap().contains("-p- "));
}

async fn meldet_falsches_passwort_und_raeumt_nicht_auf() {
    let enc = json(serde_json::json!({ "password": "geheim", "files": { "a.txt": "x" } }));
    let (_r, mut j) = job(&[("z.7z", &enc), ("z.par2", b"p")]);
    j.password = Some("falsch".into());
    let r = run_post_process(&j, &base_cfg(), &fake_tools(), PostHooks::new()).await;
    assert!(!r.ok);
    assert_eq!(r.message, "Falsches Passwort");
    assert_eq!(r.final_dir, j.dir);
    assert_eq!(names(&j.dir), vec!["z.7z", "z.par2"]);
}

async fn exit_code_1_ist_erfolg_code_2_fehler() {
    let (_r, j) = job(&[("w.zip", &json(serde_json::json!({ "warn": true, "files": { "a.txt": "x" } })))]);
    assert!(run_post_process(&j, &base_cfg(), &fake_tools(), PostHooks::new()).await.ok);
    let (_r2, j2) = job(&[("bad.zip", b"kein json"), ("bad.par2", b"x")]);
    let r2 = run_post_process(&j2, &base_cfg(), &fake_tools(), PostHooks::new()).await;
    assert!(!r2.ok);
    assert!(r2.message.starts_with("Entpacken fehlgeschlagen: bad.zip"), "{}", r2.message);
    assert!(names(&j2.dir).contains(&"bad.zip".to_string()));
}

async fn meldet_fehlenden_entpacker() {
    let (_r, j) = job(&[("a.rar", b"x")]);
    let r = run_post_process(&j, &base_cfg(), &FoundTools::default(), PostHooks::new()).await;
    assert!(!r.ok);
    assert!(r.message.contains("Entpacker"), "{}", r.message);
}

/// K2: lose Nutzdatei neben einem Archiv geht weder ohne noch mit „alles aufräumen“ verloren.
async fn lose_datei_neben_archiv_landet_im_ziel() {
    for cleanup_all in [false, true] {
        let archive = json(serde_json::json!({ "files": { "subs.srt": "Hallo" } }));
        let (_r, j) = job(&[("movie.mkv", b"video"), ("subs.7z", &archive), ("rel.sfv", b"s"), ("0003.neobinz-part", b"t")]);
        let cfg = nb_core::PostConfig { cleanup_all, ..base_cfg() };
        let r = run_post_process(&j, &cfg, &fake_tools(), PostHooks::new()).await;
        assert!(r.ok, "{}", r.message);
        assert_eq!(names(&j.target_dir), vec!["movie.mkv", "rel.sfv", "subs.srt"], "cleanupAll={cleanup_all}");
        assert_eq!(fs::read(Path::new(&j.target_dir).join("movie.mkv")).unwrap(), b"video");
        if cleanup_all {
            assert!(!Path::new(&j.dir).exists());
        } else {
            // nur die Teildatei bleibt zurück (wird nicht als Nutzdatei verschoben)
            assert_eq!(names(&j.dir), vec!["0003.neobinz-part"]);
        }
    }
}

/// 0.6.4: nicht fertiggestellte Datei → bei „alles aufräumen“ bleibt der Download-Ordner samt par2 und Teildatei.
async fn unfertige_datei_verhindert_aufraeumen() {
    let archive = json(serde_json::json!({ "files": { "film.mkv": "video" } }));
    let (_r, mut j) = job(&[("rel.7z", &archive), ("rel.par2", b"x"), ("0002.neobinz-part", b"halb"), ("rel.nfo", b"n")]);
    j.unfinished_files = true;
    let cfg = nb_core::PostConfig { par2: false, cleanup_all: true, ..base_cfg() };
    let r = run_post_process(&j, &cfg, &fake_tools(), PostHooks::new()).await;
    assert!(r.ok, "{}", r.message);
    assert_eq!(names(&j.target_dir), vec!["film.mkv", "rel.nfo"]);
    assert_eq!(names(&j.dir), vec!["0002.neobinz-part", "rel.7z", "rel.par2"], "nichts gelöscht");
}

/// 0.6.4: fehlende Artikel ohne par2-Bestätigung → par2 und Archive bleiben; leerer Ordner wird entfernt.
async fn fehlende_artikel_ohne_par2_behalten_quellen() {
    let archive = json(serde_json::json!({ "files": { "film.mkv": "video" } }));
    let (_r, mut j) = job(&[("rel.7z", &archive), ("rel.par2", b"x")]);
    j.missing_articles = true;
    let cfg = nb_core::PostConfig { par2: false, ..base_cfg() };
    let r = run_post_process(&j, &cfg, &fake_tools(), PostHooks::new()).await;
    assert!(r.ok, "{}", r.message);
    assert!(!r.par2_verified);
    assert_eq!(names(&j.dir), vec!["rel.7z", "rel.par2"]);

    let (_r2, mut j2) = job(&[("film.mkv", b"video")]);
    j2.missing_articles = true;
    let cfg = nb_core::PostConfig { par2: false, cleanup_all: true, ..base_cfg() };
    let r = run_post_process(&j2, &cfg, &fake_tools(), PostHooks::new()).await;
    assert!(r.ok, "{}", r.message);
    assert_eq!(names(&j2.target_dir), vec!["film.mkv"]);
    assert!(!Path::new(&j2.dir).exists(), "leerer Ordner entfernt");
}

async fn ohne_extract_werden_archive_verschoben() {
    let (_r, j) = job(&[("a.rar", b"x")]);
    let cfg = nb_core::PostConfig { extract: false, ..base_cfg() };
    let r = run_post_process(&j, &cfg, &fake_tools(), PostHooks::new()).await;
    assert!(r.ok);
    assert_eq!(names(&j.target_dir), vec!["a.rar"]);
}

async fn bricht_entpacken_ab_und_beendet_das_werkzeug() {
    let (_r, j) = job(&[("slow.7z", &json(serde_json::json!({ "sleep": 30, "files": { "a.txt": "x" } })))]);
    let cancel = CancelFlag::new();
    let c2 = cancel.clone();
    let cfg = nb_core::PostConfig { script: format!("\"{}\" --exit3", me()), ..base_cfg() };
    let rec = Rec::default();
    let hooks = rec.hooks().with_cancel(cancel).on_stage(move |st| {
        if st == PostStage::Extract {
            let c = c2.clone();
            std::thread::spawn(move || {
                std::thread::sleep(Duration::from_millis(500));
                c.cancel();
            });
        }
    });
    let t = Instant::now();
    let r = run_post_process(&j, &cfg, &fake_tools(), hooks).await;
    assert!(t.elapsed() < Duration::from_secs(10), "Abbruch dauerte {:?}", t.elapsed());
    assert!(!r.ok);
    assert_eq!(r.message, "Nachbearbeitung abgebrochen");
    assert!(!Path::new(&j.target_dir).join("a.txt").exists());
    assert_eq!(names(&j.dir), vec!["slow.7z"]);
}

async fn path_traversal_im_archiv_wird_entfernt() {
    #[cfg(unix)]
    {
        // Fake-7z legt einen Symlink an, der aus dem Ziel herausführt → Abbruch mit Meldung
        let root = tempfile::tempdir().unwrap();
        let (_r, j) = job(&[("a.7z", &json(serde_json::json!({ "files": { "ok.txt": "x" } })))]);
        fs::create_dir_all(&j.target_dir).unwrap();
        std::os::unix::fs::symlink(root.path(), Path::new(&j.target_dir).join("link")).unwrap();
        let r = run_post_process(&j, &base_cfg(), &fake_tools(), PostHooks::new()).await;
        assert!(!r.ok);
        assert_eq!(r.message, "Entpacken abgebrochen: 1 unzulässige(r) Pfad(e) im Archiv entfernt");
        assert_eq!(names(&j.target_dir), vec!["ok.txt"]);
        assert!(root.path().exists());
    }
}

// ------------------------------------------------------------ Mini-Testlauf

type BoxFut = Pin<Box<dyn Future<Output = ()>>>;
type TestFn = fn() -> BoxFut;

macro_rules! tests {
    ($($name:ident),* $(,)?) => {
        vec![$((stringify!($name), (|| Box::pin($name()) as BoxFut) as TestFn)),*]
    };
}

fn main() {
    let args: Vec<String> = std::env::args().collect();
    if std::env::var_os("NB_FAKE_TOOL").is_some() {
        std::process::exit(fake_main(&args[1..]));
    }
    let log = std::env::temp_dir().join(format!("nb-fake7z-{}.log", std::process::id()));
    // SAFETY: noch einthreadig – vor dem Start jeder Laufzeit und jedes Kindprozesses.
    unsafe {
        std::env::set_var("NB_FAKE_TOOL", "1");
        std::env::set_var("FAKE_THREADS_LOG", &log);
    }
    let filters: Vec<&String> = args[1..].iter().filter(|a| !a.starts_with('-')).collect();
    let all: Vec<(&str, TestFn)> = tests![
        run_tool_sammelt_ausgabe_und_exitcode,
        run_tool_begrenzt_protokollzeilen_und_filtert_fortschritt,
        run_tool_beendet_prozess_bei_abbruch,
        fuehrt_skript_mit_dir_name_status_aus_ohne_shell,
        skript_fehler_landen_in_der_meldung,
        fuehrt_cmd_skript_unter_windows_aus,
        entpackt_raeumt_auf_entfernt_wurzelordner,
        behaelt_wurzelordner_und_archive_wenn_ausgeschaltet,
        entpackt_verschachtelte_archive_und_loescht_das_innere,
        uebergibt_passwort_bzw_p_minus_und_mmt,
        meldet_falsches_passwort_und_raeumt_nicht_auf,
        exit_code_1_ist_erfolg_code_2_fehler,
        meldet_fehlenden_entpacker,
        ohne_extract_werden_archive_verschoben,
        lose_datei_neben_archiv_landet_im_ziel,
        unfertige_datei_verhindert_aufraeumen,
        fehlende_artikel_ohne_par2_behalten_quellen,
        bricht_entpacken_ab_und_beendet_das_werkzeug,
        path_traversal_im_archiv_wird_entfernt,
    ];
    let selected: Vec<_> = all.into_iter().filter(|(n, _)| filters.is_empty() || filters.iter().any(|f| n.contains(f.as_str()))).collect();
    println!("\nrunning {} tests", selected.len());
    let (mut passed, mut failed) = (0, Vec::new());
    for (name, f) in selected {
        let res = std::panic::catch_unwind(AssertUnwindSafe(|| {
            let rt = tokio::runtime::Builder::new_multi_thread().worker_threads(2).enable_all().build().unwrap();
            rt.block_on(f());
        }));
        match res {
            Ok(()) => {
                println!("test {name} ... ok");
                passed += 1;
            }
            Err(_) => {
                println!("test {name} ... FAILED");
                failed.push(name);
            }
        }
    }
    let _ = fs::remove_file(&log);
    let status = if failed.is_empty() { "ok" } else { "FAILED" };
    println!("\ntest result: {status}. {passed} passed; {} failed; 0 ignored\n", failed.len());
    if !failed.is_empty() {
        println!("failures: {failed:?}");
        std::process::exit(101);
    }
}
