//! Port von tests/postprocess.test.ts (Teile ohne Fake-Werkzeug; die mit Fake-7z stehen in fake_tools.rs)
//! plus Tests mit echtem 7-Zip (Passwort, Wurzelordner) und synthetischem par2-Index.
mod common;

use std::fs;
use std::path::Path;
use std::process::Command;
use std::sync::Arc;

use common::*;
use md5::{Digest, Md5};
use nb_core::{FoundTools, PostJob, PostStage, ToolPaths};
use nb_post::*;
use regex::Regex;

macro_rules! need {
    ($e:expr, $what:literal) => {
        match $e {
            Some(p) => p,
            None => {
                eprintln!(concat!("übersprungen: ", $what, " fehlt"));
                return;
            }
        }
    };
}

fn sv(v: &[&str]) -> Vec<String> {
    v.iter().map(|s| s.to_string()).collect()
}

// ------------------------------------------------------------ findFirstVolumes

#[test]
fn erkennt_erste_volumes() {
    let names = sv(&[
        "a.rar", "a.r00", "a.r01", "b.part01.rar", "b.part02.rar", "b.part10.rar", "c.part1.rar", "c.part2.rar",
        "d.part001.rar", "d.part002.rar", "e.7z", "f.7z.001", "f.7z.002", "g.zip", "h.zip.001", "h.zip.002",
        "movie.mkv", "x.nfo", "i.PART01.RAR", "j.part11.rar",
    ]);
    assert_eq!(
        find_first_volumes(&names),
        sv(&["a.rar", "b.part01.rar", "c.part1.rar", "d.part001.rar", "e.7z", "f.7z.001", "g.zip", "h.zip.001", "i.PART01.RAR"])
    );
}

#[test]
fn liefert_nichts_ohne_archive_und_ignoriert_reine_r00_reste() {
    assert!(find_first_volumes(&sv(&["a.mkv", "b.nfo", "c.r00", "c.r01"])).is_empty());
}

#[test]
fn volumes_of_wie_ts() {
    let all = sv(&["a.rar", "a.r00", "a.r01", "ab.rar", "b.part01.rar", "b.part02.rar", "f.7z.001", "f.7z.002", "f.7z.003", "g.zip", "x.nfo"]);
    assert_eq!(volumes_of("a.rar", &all), sv(&["a.rar", "a.r00", "a.r01"]));
    assert_eq!(volumes_of("b.part01.rar", &all), sv(&["b.part01.rar", "b.part02.rar"]));
    assert_eq!(volumes_of("f.7z.001", &all), sv(&["f.7z.001", "f.7z.002", "f.7z.003"]));
    assert_eq!(volumes_of("g.zip", &all), sv(&["g.zip"]));
    assert_eq!(volumes_of("x.nfo", &all), sv(&["x.nfo"]));
    // Sonderzeichen im Namen werden maskiert
    let odd = sv(&["a+b (1).rar", "a+b (1).r00", "aab (1).r00"]);
    assert_eq!(volumes_of("a+b (1).rar", &odd), sv(&["a+b (1).rar", "a+b (1).r00"]));
}

// ------------------------------------------------------------ splitCommandLine

#[test]
fn split_command_line_trennt_quote_bewusst() {
    assert_eq!(split_command_line(r#"a b  "c d" 'e f' g"h i"j"#), sv(&["a", "b", "c d", "e f", "gh ij"]));
    assert_eq!(split_command_line(r#""C:\Program Files\x.exe" --dir {dir}"#), sv(&[r"C:\Program Files\x.exe", "--dir", "{dir}"]));
    assert!(split_command_line("  ").is_empty());
    assert_eq!(split_command_line(r#"x """#), sv(&["x", ""]));
    assert_eq!(split_command_line(r#""a \"b\" c""#), sv(&[r#"a "b" c"#]));
}

// ------------------------------------------------------------ par2-Fähigkeiten

#[test]
fn parse_caps_wie_ts() {
    let turbo = parse_caps("par2cmdline-turbo version 1.1.1\n", "  -m<n>    : Memory\n  -t<n>    : threads\n  -T<n>    : files in parallel\n");
    assert_eq!([turbo.threads, turbo.file_threads, turbo.memory], [true, true, true]);
    assert_eq!(turbo.version, "par2cmdline-turbo version 1.1.1");
    let old = parse_caps("par2cmdline version 0.4\n", "usage: par2 ...\n");
    assert_eq!([old.threads, old.file_threads, old.memory], [false, false, false]);
    let mid = parse_caps("par2cmdline version 0.8.1\n", "  -t<n> : threads\n");
    assert_eq!([mid.threads, mid.file_threads], [true, false]);
}

#[test]
fn build_par2_args_setzt_t_gross_t_und_m_passend() {
    let caps = Par2Caps { threads: true, file_threads: true, memory: true, version: String::new() };
    let a = build_par2_args(&caps, Par2Mode::Verify, "/x/a.par2", Par2Env { cores: Some(16), free_mem: Some(8 * 1024u64.pow(3)) });
    assert_eq!(a, sv(&["v", "-t16", "-T8", "-m2048", "--", "/x/a.par2"]));
    let r = build_par2_args(&caps, Par2Mode::Repair, "f", Par2Env { cores: Some(4), free_mem: Some(64 * 1024u64.pow(3)) });
    assert!(r.contains(&"-m4096".to_string()));
    assert!(r.contains(&"-T4".to_string()));
    assert_eq!(r[0], "r");
    // wenig Speicher → kein -m
    let low = build_par2_args(&caps, Par2Mode::Verify, "f", Par2Env { cores: Some(0), free_mem: Some(100 * 1024 * 1024) });
    assert_eq!(low, sv(&["v", "-t1", "-T1", "--", "f"]));
    let none = build_par2_args(&Par2Caps::default(), Par2Mode::Verify, "f", Par2Env::default());
    assert_eq!(none, sv(&["v", "--", "f"]));
}

#[test]
fn interpret_par2_wie_ts() {
    assert_eq!(interpret_par2(Some(0), "All files are correct").state, Par2State::Ok);
    assert_eq!(interpret_par2(Some(1), "Repair is required.").state, Par2State::Repairable);
    assert_eq!(interpret_par2(Some(2), "Repair is not possible.").state, Par2State::Impossible);
    assert_eq!(interpret_par2(None, "").state, Par2State::Unknown);
}

#[tokio::test]
async fn erkennt_faehigkeiten_des_echten_par2_binaries() {
    let par2 = need!(par2_bin(), "par2-Binary");
    clear_par2_caps_cache();
    let caps = detect_par2_caps(&par2).await;
    assert!(caps.threads);
    assert!(caps.file_threads);
    assert!(Regex::new("(?i)par2cmdline").unwrap().is_match(&caps.version), "{}", caps.version);
    let again = detect_par2_caps(&par2).await;
    assert!(Arc::ptr_eq(&caps, &again), "Ergebnis ist gecacht");
    let args = build_par2_args(&caps, Par2Mode::Verify, "x.par2", Par2Env::default());
    let cores = available_parallelism();
    assert!(args.contains(&format!("-t{cores}")));
    assert!(args.contains(&format!("-T{}", cores.min(8))));
}

#[test]
fn systemwerte_plausibel() {
    assert!(available_parallelism() >= 1);
    assert!(free_memory() > 0);
}

// ------------------------------------------------------------ findTools

#[test]
fn find_tools_nutzt_konfigurierte_pfade_zuerst() {
    let d = tempfile::tempdir().unwrap();
    let p = d.path().join("mypar2.exe");
    fs::write(&p, "x").unwrap();
    let missing = s(&d.path().join("gibtsnicht"));
    let t = find_tools(&ToolPaths { par2: s(&p), seven_zip: String::new(), unrar: missing.clone() }, d.path());
    assert_eq!(t.par2, Some(s(&p)));
    assert!(t.unrar.is_none() || t.unrar != Some(missing));
}

#[test]
fn find_tools_findet_par2_in_konfiguriertem_ordner() {
    let par2 = need!(par2_bin(), "par2-Binary");
    let dir = Path::new(&par2).parent().unwrap();
    let t = find_tools(&ToolPaths { par2: s(dir), ..Default::default() }, Path::new("/gibt/es/nicht"));
    assert_eq!(t.par2.map(|x| x.to_lowercase()), Some(par2.to_lowercase()));
}

#[test]
fn find_tools_findet_mitgelieferte_werkzeuge_neben_der_exe() {
    let app = tempfile::tempdir().unwrap();
    let ext = if cfg!(windows) { ".exe" } else { "" };
    let par2 = app.path().join("tools").join("par2").join(format!("par2{ext}"));
    let sz = app.path().join("tools").join("7zip").join(format!("7z{ext}"));
    for f in [&par2, &sz] {
        fs::create_dir_all(f.parent().unwrap()).unwrap();
        fs::write(f, "x").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(f, fs::Permissions::from_mode(0o755)).unwrap();
        }
    }
    let t = find_tools(&ToolPaths::default(), app.path());
    assert_eq!(t.par2, Some(s(&par2)));
    assert_eq!(t.seven_zip, Some(s(&sz)));
    #[cfg(unix)]
    {
        // nicht ausführbar → wird nicht genommen
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&par2, fs::Permissions::from_mode(0o644)).unwrap();
        let t = find_tools(&ToolPaths::default(), app.path());
        assert_ne!(t.par2, Some(s(&par2)));
    }
}

#[test]
fn find_tools_findet_echtes_7zip_unter_windows() {
    if !cfg!(windows) {
        eprintln!("übersprungen: nur Windows");
        return;
    }
    let sz = need!(seven_zip_bin(), "7-Zip");
    let t = find_tools(&ToolPaths::default(), Path::new(r"C:\gibt\es\nicht"));
    assert!(t.seven_zip.is_some(), "7-Zip nicht gefunden (erwartet {sz})");
}

// ------------------------------------------------------------ runTool / buildCommand

#[tokio::test]
async fn run_tool_fuehrt_mjs_ueber_node_aus_und_sammelt_ausgabe() {
    let d = tempfile::tempdir().unwrap();
    let sp = d.path().join("t.mjs");
    fs::write(&sp, "console.log('hallo'); console.error('fehler'); process.exit(3);").unwrap();
    assert_eq!(build_command(&s(&sp), &sv(&["a"])), ToolCommand { cmd: "node".into(), args: vec![s(&sp), "a".into()] });
    assert_eq!(build_command("7z", &sv(&["x"])).cmd, "7z");
    if Command::new("node").arg("--version").output().is_err() {
        eprintln!("übersprungen: node fehlt");
        return;
    }
    let rec = Rec::default();
    let l = rec.logs.clone();
    let log: LogFn = Arc::new(move |m| l.lock().unwrap().push(m.to_string()));
    let r = run_tool(&s(&sp), &[], RunOpts { log: Some(log), ..Default::default() }).await;
    assert_eq!(r.code, Some(3));
    let logs = rec.logs();
    assert!(logs.iter().any(|l| l.contains("hallo")) && logs.iter().any(|l| l.contains("fehler")), "{logs:?}");
    assert!(logs.iter().all(|l| l.starts_with("[t.mjs] ")));
}

#[tokio::test]
async fn run_tool_meldet_fehlendes_programm_ohne_absturz() {
    let r = run_tool(&s(&std::env::temp_dir().join("gibt-es-nicht-xyz.exe")), &[], RunOpts::default()).await;
    assert_eq!(r.code, None);
    assert!(r.error.is_some());
}

// ------------------------------------------------------------ Path-Traversal-Schutz

fn make_dir_link(target: &Path, link: &Path) -> bool {
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(target, link).is_ok()
    }
    #[cfg(windows)]
    {
        // Junction (braucht keine Admin-Rechte)
        Command::new("cmd")
            .args(["/c", "mklink", "/J"])
            .arg(link)
            .arg(target)
            .output()
            .is_ok_and(|o| o.status.success())
    }
}

#[test]
fn entfernt_verknuepfungen_die_aus_dem_zielordner_herausfuehren() {
    let root = tempfile::tempdir().unwrap();
    let outside = root.path().join("outside");
    let target = root.path().join("target");
    fs::create_dir(&outside).unwrap();
    fs::create_dir(&target).unwrap();
    fs::write(outside.join("geheim.txt"), "s").unwrap();
    fs::write(target.join("ok.txt"), "ok").unwrap();
    if !make_dir_link(&outside, &target.join("link")) {
        eprintln!("übersprungen: keine Rechte für Links");
        return;
    }
    let logs = std::sync::Mutex::new(Vec::new());
    let bad = remove_escaping_entries(&target, &|m| logs.lock().unwrap().push(m.to_string()));
    assert_eq!(bad.len(), 1);
    assert_eq!(names(&target), vec!["ok.txt"]);
    assert!(outside.join("geheim.txt").exists(), "Ziel der Verknüpfung bleibt unangetastet");
    assert!(!logs.lock().unwrap().is_empty());
}

#[test]
fn entfernt_auch_dateiverknuepfungen_nach_draussen() {
    #[cfg(unix)]
    {
        let root = tempfile::tempdir().unwrap();
        let target = root.path().join("t");
        fs::create_dir_all(target.join("sub")).unwrap();
        fs::write(root.path().join("geheim.txt"), "s").unwrap();
        std::os::unix::fs::symlink(root.path().join("geheim.txt"), target.join("sub").join("l.txt")).unwrap();
        // auch ein Link, der nach innen zeigt, ist ein Link und wird entfernt
        fs::write(target.join("a.txt"), "a").unwrap();
        std::os::unix::fs::symlink(target.join("a.txt"), target.join("b.txt")).unwrap();
        let bad = remove_escaping_entries(&target, &|_| {});
        assert_eq!(bad.len(), 2);
        assert_eq!(names(&target), vec!["a.txt", "sub"]);
        assert!(names(target.join("sub")).is_empty());
        assert!(root.path().join("geheim.txt").exists());
    }
}

#[test]
fn laesst_normale_dateien_in_ruhe() {
    let root = tempfile::tempdir().unwrap();
    fs::create_dir_all(root.path().join("a").join("b")).unwrap();
    fs::write(root.path().join("a").join("b").join("f.txt"), "x").unwrap();
    assert!(remove_escaping_entries(root.path(), &|_| {}).is_empty());
    assert!(remove_escaping_entries(&root.path().join("fehlt"), &|_| {}).is_empty());
}

// ------------------------------------------------------------ runPostProcess ohne Werkzeuge

fn no_tools() -> FoundTools {
    FoundTools::default()
}

#[tokio::test]
async fn verschiebt_dateien_ins_ziel_und_loescht_par2() {
    let (_root, j) = job(&[("film.mkv", b"daten"), ("film.nfo", b"info"), ("film.par2", b"kein echtes par2")]);
    let rec = Rec::default();
    let r = run_post_process(&j, &base_cfg(), &no_tools(), rec.hooks()).await;
    assert!(r.ok, "{}", r.message);
    assert_eq!(r.final_dir, j.target_dir);
    assert_eq!(names(&j.target_dir), vec!["film.mkv", "film.nfo"]);
    let st = rec.stages();
    assert!(st.contains(&PostStage::Deobfuscate) && st.contains(&PostStage::Cleanup));
    assert!(!Path::new(&j.dir).exists(), "leerer Download-Ordner wird entfernt");
    assert_eq!(r.message, "Fertig: par2 nicht gefunden, Prüfung übersprungen, 2 Datei(en) verschoben");
    assert!(!r.par2_verified, "ohne par2-Werkzeug nicht bestätigt");
}

#[tokio::test]
async fn download_ordner_fehlt() {
    let (_root, mut j) = job(&[]);
    j.dir = s(&Path::new(&j.dir).join("weg"));
    let r = run_post_process(&j, &base_cfg(), &no_tools(), PostHooks::new()).await;
    assert!(!r.ok);
    assert_eq!(r.message, "Download-Ordner nicht gefunden");
}

#[tokio::test]
async fn gleicher_ordner_bleibt_unveraendert_und_namen_kollidieren_nicht() {
    let (root, mut j) = job(&[("a.bin", b"neu")]);
    // gleicher Ziel- und Download-Ordner: nichts wird verschoben
    j.target_dir = j.dir.clone();
    let r = run_post_process(&j, &base_cfg(), &no_tools(), PostHooks::new()).await;
    assert!(r.ok);
    assert_eq!(r.final_dir, j.dir);
    assert_eq!(names(&j.dir), vec!["a.bin"]);
    // Ziel hat schon eine gleichnamige Datei → "a (1).bin"
    let out = root.path().join("out");
    fs::create_dir_all(&out).unwrap();
    fs::write(out.join("a.bin"), "alt").unwrap();
    j.target_dir = s(&out);
    let r = run_post_process(&j, &base_cfg(), &no_tools(), PostHooks::new()).await;
    assert!(r.ok);
    assert_eq!(names(&out), vec!["a (1).bin", "a.bin"]);
    assert_eq!(fs::read_to_string(out.join("a.bin")).unwrap(), "alt");
}

// ------------------------------------------------------------ „per MD5 geprüft“ (synthetischer par2-Index)

fn packet(ptype: &[u8; 16], body: &[u8]) -> Vec<u8> {
    let set = [9u8; 16];
    let mut body = body.to_vec();
    while !body.len().is_multiple_of(4) {
        body.push(0);
    }
    let mut h = Md5::new();
    h.update(set);
    h.update(ptype);
    h.update(&body);
    let mut p = b"PAR2\0PKT".to_vec();
    p.extend_from_slice(&((64 + body.len()) as u64).to_le_bytes());
    p.extend_from_slice(&h.finalize());
    p.extend_from_slice(&set);
    p.extend_from_slice(ptype);
    p.extend_from_slice(&body);
    p
}

fn index_for(files: &[(&str, &[u8])]) -> Vec<u8> {
    let mut out = Vec::new();
    for (i, (name, data)) in files.iter().enumerate() {
        let mut b = vec![i as u8 + 1; 16];
        b.extend_from_slice(&Md5::digest(data));
        b.extend_from_slice(&Md5::digest(&data[..data.len().min(16384)]));
        b.extend_from_slice(&(data.len() as u64).to_le_bytes());
        b.extend_from_slice(name.as_bytes());
        out.extend(packet(b"PAR 2.0\0FileDesc", &b));
    }
    out
}

#[tokio::test]
async fn ueberspringt_par2_wenn_alles_per_md5_bestaetigt() {
    let a = random_bytes(3000);
    let b = random_bytes(200);
    let idx = index_for(&[("Film.mkv", &a), ("Film.nfo", &b)]);
    let (_root, mut j) = job(&[("Film.mkv", &a), ("Film.nfo", &b), ("Film.par2", &idx)]);
    let main = Path::new(&j.dir).join("Film.par2");
    let dir = Path::new(&j.dir).to_path_buf();
    assert!(!all_verified_by_md5(&dir, &main, &[]));
    assert!(!all_verified_by_md5(&dir, &main, &sv(&["film.mkv"])));
    assert!(all_verified_by_md5(&dir, &main, &sv(&["film.mkv", "FILM.NFO"])));
    assert!(!all_verified_by_md5(&dir, &dir.join("fehlt.par2"), &sv(&["film.mkv", "film.nfo"])));
    j.verified_files = sv(&["Film.mkv", "Film.nfo"]);
    // par2 "vorhanden", aber nicht startbar: darf wegen der MD5-Bestätigung gar nicht laufen
    let tools = FoundTools { par2: Some(s(&dir.join("kein-par2.exe"))), ..Default::default() };
    let rec = Rec::default();
    let r = run_post_process(&j, &base_cfg(), &tools, rec.hooks()).await;
    assert!(r.ok, "{}", r.message);
    assert_eq!(r.message, "Fertig: per MD5 geprüft, 2 Datei(en) verschoben");
    assert!(r.par2_verified, "per MD5 bestätigt zählt als par2-geprüft");
    assert!(!rec.stages().contains(&PostStage::Verify));
    assert!(rec.logs().iter().any(|l| l.contains("zweite Prüfung übersprungen")));
    // Größe geändert → keine Bestätigung mehr
    let (_r2, j2) = job(&[("Film.mkv", &a[..100]), ("Film.nfo", &b), ("Film.par2", &idx)]);
    assert!(!all_verified_by_md5(Path::new(&j2.dir), &Path::new(&j2.dir).join("Film.par2"), &sv(&["Film.mkv", "Film.nfo"])));
}

// ------------------------------------------------------------ runPostProcess mit echtem par2

fn make_par2_job(par2: &str) -> (tempfile::TempDir, PostJob, Vec<(String, Vec<u8>)>) {
    let data = vec![
        ("Film.Name.mkv".to_string(), random_bytes(400_000)),
        ("Film.Name.nfo".to_string(), random_bytes(6_000)),
        ("extra.bin".to_string(), random_bytes(60_000)),
    ];
    let files: Vec<(&str, &[u8])> = data.iter().map(|(n, b)| (n.as_str(), b.as_slice())).collect();
    let (root, j) = job(&files);
    let c = Command::new(par2)
        .args(["c", "-q", "-s20000", "-r40", "--", "Film.Name.par2"])
        .args(data.iter().map(|(n, _)| n.as_str()))
        .current_dir(&j.dir)
        .output()
        .unwrap();
    assert!(c.status.success(), "{}{}", String::from_utf8_lossy(&c.stdout), String::from_utf8_lossy(&c.stderr));
    (root, j, data)
}

fn par2_tools(par2: &str) -> FoundTools {
    FoundTools { par2: Some(par2.to_string()), ..Default::default() }
}

#[tokio::test]
async fn echtes_par2_intakter_satz_verifiziert_und_verschiebt() {
    let par2 = need!(par2_bin(), "par2-Binary");
    let (_root, j, data) = make_par2_job(&par2);
    let rec = Rec::default();
    let r = run_post_process(&j, &base_cfg(), &par2_tools(&par2), rec.hooks()).await;
    assert!(r.ok, "{}", r.message);
    assert!(!r.repaired);
    assert!(r.par2_verified);
    let st = rec.stages();
    assert!(st.contains(&PostStage::Verify) && !st.contains(&PostStage::Repair));
    for (n, b) in &data {
        assert_eq!(&fs::read(Path::new(&j.target_dir).join(n)).unwrap(), b);
    }
    let re = Regex::new(r"-t\d+|Threads").unwrap();
    assert!(rec.logs().iter().any(|l| re.is_match(l)), "Thread-Info wird geloggt");
    assert!(r.message.contains("par2 geprüft"), "{}", r.message);
}

#[tokio::test]
async fn echtes_par2_repariert_beschaedigte_und_fehlende_dateien() {
    let par2 = need!(par2_bin(), "par2-Binary");
    let (_root, j, data) = make_par2_job(&par2);
    let dir = Path::new(&j.dir);
    let mut damaged = data[0].1.clone();
    for i in 0..50 {
        damaged[1000 + i * 37] ^= 0xff;
    }
    fs::write(dir.join("Film.Name.mkv"), damaged).unwrap();
    fs::remove_file(dir.join("extra.bin")).unwrap();
    let rec = Rec::default();
    let r = run_post_process(&j, &base_cfg(), &par2_tools(&par2), rec.hooks()).await;
    assert!(r.ok, "{}", r.message);
    assert!(r.repaired);
    assert!(r.par2_verified);
    assert!(rec.stages().contains(&PostStage::Repair));
    assert_eq!(names(&j.target_dir), vec!["Film.Name.mkv", "Film.Name.nfo", "extra.bin"]);
    for (n, b) in &data {
        assert_eq!(&fs::read(Path::new(&j.target_dir).join(n)).unwrap(), b, "{n}");
    }
    assert!(!dir.exists(), "Sicherungskopien weg, Download-Ordner leer und entfernt");
}

#[tokio::test]
async fn echtes_par2_meldet_nicht_reparierbare_schaeden_und_laesst_dateien_liegen() {
    let par2 = need!(par2_bin(), "par2-Binary");
    let (_root, j, _) = make_par2_job(&par2);
    let dir = Path::new(&j.dir);
    fs::remove_file(dir.join("Film.Name.mkv")).unwrap();
    fs::remove_file(dir.join("extra.bin")).unwrap();
    // Recovery-Volumes entfernen → keine Chance
    for f in names(dir) {
        if f.to_lowercase().contains(".vol") {
            fs::remove_file(dir.join(f)).unwrap();
        }
    }
    let r = run_post_process(&j, &base_cfg(), &par2_tools(&par2), PostHooks::new()).await;
    assert!(!r.ok);
    assert!(Regex::new("nicht möglich|fehlgeschlagen").unwrap().is_match(&r.message), "{}", r.message);
    assert_eq!(r.final_dir, j.dir);
    assert!(names(dir).contains(&"Film.Name.nfo".to_string()));
}

#[tokio::test]
async fn echtes_par2_deobfuskiert_repariert_und_entpackt_in_einem_lauf() {
    let par2 = need!(par2_bin(), "par2-Binary");
    let (_root, j, data) = make_par2_job(&par2);
    let dir = Path::new(&j.dir);
    fs::rename(dir.join("Film.Name.mkv"), dir.join(nb_core::config::random_hex(8))).unwrap();
    let r = run_post_process(&j, &base_cfg(), &par2_tools(&par2), PostHooks::new()).await;
    assert!(r.ok, "{}", r.message);
    assert!(r.renamed.iter().any(|x| x.to == "Film.Name.mkv"));
    assert_eq!(fs::read(Path::new(&j.target_dir).join("Film.Name.mkv")).unwrap(), data[0].1);
}

// ------------------------------------------------------------ Fortschrittsanzeige

#[test]
fn par2_ausgabe_ergibt_gesamtfortschritt_ueber_alle_dateien() {
    let seen = std::sync::Mutex::new(Vec::<(Option<f64>, String)>::new());
    {
        let mut feed = par2_progress_parser(|p, d| seen.lock().unwrap().push((p, d.to_string())));
        feed("Loading: 55.0%\r");
        feed("There are 4 recoverable files and 0 other files.\r\n");
        feed("Scanning: \"a.rar\": 50.0%\r");
        feed("Target: \"a.rar\" - found.\r\nScanning: \"b.rar\": 50.0%\r");
        feed("Target: \"b.rar\" - damaged. Found 3 of 4 data blocks.\r\n");
        feed("Repairing: 42.5%\r");
    }
    let seen = seen.into_inner().unwrap();
    let rounded: Vec<Option<i64>> = seen.iter().map(|(p, _)| p.map(|v| v.round() as i64)).collect();
    assert_eq!(rounded, vec![None, Some(13), Some(38), Some(50), Some(43)]);
    assert_eq!(seen[0].1, "Lade Reparaturdaten");
    assert_eq!(seen[2].1, "Prüfe Datei 2 von 4");
    assert_eq!(seen[4].1, "Repariere");
    assert_eq!(percent_in("\u{8}\u{8}\u{8}\u{8}  7% 2 - film.mkv\u{8}\u{8}\u{8}\u{8} 63% 3 - film.mkv"), Some(63.0));
    assert_eq!(percent_in("Everything is Ok"), None);
    assert_eq!(percent_in("999%"), None);
}

#[test]
fn par2_zeilen_ueber_zwei_bloecke_zaehlen_trotzdem() {
    let seen = std::sync::Mutex::new(Vec::<Option<i64>>::new());
    {
        let mut feed = par2_progress_parser(|v, _| seen.lock().unwrap().push(v.map(|x| x.round() as i64)));
        feed("There are 2 recover");
        feed("able files and 0 other files.\r\nTarget: \"a.r");
        feed("ar\" - found.\r\n");
    }
    assert_eq!(seen.into_inner().unwrap(), vec![Some(50)]);
}

#[tokio::test]
async fn meldet_echten_fortschritt_beim_pruefen_und_entpacken() {
    let par2 = need!(par2_bin(), "par2-Binary");
    let found = find_tools(&ToolPaths { par2: par2.clone(), ..Default::default() }, Path::new("/gibt/es/nicht"));
    let sz = need!(found.seven_zip.clone(), "7-Zip");
    let dir = tempfile::Builder::new().prefix("nb-prog-").tempdir().unwrap();
    let target = tempfile::Builder::new().prefix("nb-prog-out-").tempdir().unwrap();
    fs::write(dir.path().join("inhalt.bin"), random_bytes(12 * 1024 * 1024)).unwrap();
    let st = Command::new(&sz).args(["a", "-v3m", "-mx0", "paket.7z", "inhalt.bin"]).current_dir(dir.path()).output().unwrap();
    assert!(st.status.success());
    fs::remove_file(dir.path().join("inhalt.bin")).unwrap();
    let vols: Vec<String> = names(dir.path()).into_iter().filter(|n| n.starts_with("paket.7z.")).collect();
    let st = Command::new(&par2)
        .args(["c", "-q", "-q", "-r5", "-s262144", "paket.par2"])
        .args(&vols)
        .current_dir(dir.path())
        .output()
        .unwrap();
    assert!(st.status.success());
    let rec = Rec::default();
    let j = PostJob { id: "p".into(), name: "paket".into(), dir: s(dir.path()), target_dir: s(target.path()), ..Default::default() };
    let cfg = nb_core::PostConfig { strip_root_folder: false, ..base_cfg() };
    let r = run_post_process(&j, &cfg, &found, rec.hooks()).await;
    assert!(r.ok, "{}", r.message);
    let progress = rec.progress();
    let verify: Vec<f64> = progress.iter().filter(|x| x.stage == Some(PostStage::Verify)).filter_map(|x| x.percent).collect();
    let extract: Vec<f64> = progress.iter().filter(|x| x.stage == Some(PostStage::Extract)).filter_map(|x| x.percent).collect();
    assert!(!verify.is_empty(), "Prüf-Fortschritt gemeldet");
    let vmax = verify.iter().cloned().fold(0.0, f64::max);
    assert!(vmax >= 99.0, "Prüfen erreicht 100 % (max {vmax})");
    assert!(!extract.is_empty(), "Entpack-Fortschritt gemeldet");
    assert!(progress.iter().any(|x| x.stage == Some(PostStage::Extract) && x.detail.contains("Entpacke paket.7z")), "Archivname in der Anzeige");
    for w in verify.windows(2) {
        assert!(w[1] >= w[0] - 0.01, "Prüf-Fortschritt läuft nicht rückwärts: {verify:?}");
    }
    assert_eq!(names(target.path()), vec!["inhalt.bin"]);
}

// ------------------------------------------------------------ echtes 7-Zip

#[tokio::test]
async fn echtes_7zip_passwort_richtig_und_falsch() {
    let sz = need!(seven_zip_bin(), "7-Zip");
    let mk = |pw: Option<&str>| {
        let (root, mut j) = job(&[]);
        let dir = Path::new(&j.dir).to_path_buf();
        fs::write(dir.join("a.txt"), "geheimer Inhalt").unwrap();
        let st = Command::new(&sz).args(["a", "-pgeheim", "-mhe=on", "z.7z", "a.txt"]).current_dir(&dir).output().unwrap();
        assert!(st.status.success(), "{}", String::from_utf8_lossy(&st.stdout));
        fs::remove_file(dir.join("a.txt")).unwrap();
        fs::write(dir.join("z.par2"), "p").unwrap();
        j.password = pw.map(String::from);
        (root, j)
    };
    let tools = FoundTools { seven_zip: Some(sz.clone()), ..Default::default() };
    let (_r1, j) = mk(Some("geheim"));
    let r = run_post_process(&j, &base_cfg(), &tools, PostHooks::new()).await;
    assert!(r.ok, "{}", r.message);
    assert_eq!(r.extracted, sv(&["z.7z"]));
    assert_eq!(fs::read_to_string(Path::new(&j.target_dir).join("a.txt")).unwrap(), "geheimer Inhalt");
    assert!(!Path::new(&j.dir).exists());

    for pw in [Some("falsch"), None] {
        let (_r2, j) = mk(pw);
        let r = run_post_process(&j, &base_cfg(), &tools, PostHooks::new()).await;
        assert!(!r.ok);
        assert_eq!(r.message, "Falsches Passwort", "Passwort {pw:?}");
        assert_eq!(r.final_dir, j.dir);
        assert_eq!(names(&j.dir), vec!["z.7z", "z.par2"]);
    }
}

#[tokio::test]
async fn echtes_7zip_zip_volumes_mit_wurzelordner_und_verschachtelt() {
    let sz = need!(seven_zip_bin(), "7-Zip");
    let (_root, j) = job(&[]);
    let dir = Path::new(&j.dir).to_path_buf();
    let src = dir.join("Wurzel");
    fs::create_dir_all(src.join("sub")).unwrap();
    fs::write(src.join("film.mkv"), random_bytes(200_000)).unwrap();
    fs::write(src.join("sub").join("info.txt"), "i").unwrap();
    // inneres Archiv im Wurzelordner
    fs::write(dir.join("echt.txt"), "inhalt").unwrap();
    assert!(Command::new(&sz).args(["a", "inner.7z", "echt.txt"]).current_dir(&dir).output().unwrap().status.success());
    fs::rename(dir.join("inner.7z"), src.join("inner.7z")).unwrap();
    fs::remove_file(dir.join("echt.txt")).unwrap();
    assert!(Command::new(&sz).args(["a", "-tzip", "-v100k", "-mx0", "rel.zip", "Wurzel"]).current_dir(&dir).output().unwrap().status.success());
    fs::remove_dir_all(&src).unwrap();
    fs::write(dir.join("rel.nfo"), "n").unwrap();
    assert!(names(&dir).contains(&"rel.zip.002".to_string()));
    let rec = Rec::default();
    let tools = FoundTools { seven_zip: Some(sz.clone()), ..Default::default() };
    let r = run_post_process(&j, &base_cfg(), &tools, rec.hooks()).await;
    assert!(r.ok, "{} {:?}", r.message, rec.logs());
    assert_eq!(r.extracted, sv(&["rel.zip.001", "inner.7z"]));
    // lose Dateien (nfo) werden nach dem Entpacken wie ohne Archive mit verschoben
    assert_eq!(names(&j.target_dir), vec!["echt.txt", "film.mkv", "rel.nfo", "sub"]);
    assert!(names(&dir).is_empty(), "{:?}", names(&dir));
    assert!(rec.logs().iter().any(|l| l.starts_with("Wurzelordner entfernt: Wurzel")));
    // Fortschritt kommt beim Entpacken an
    assert!(rec.progress().iter().any(|x| x.stage == Some(PostStage::Extract) && x.percent.is_some()));
}
