//! Port von tests/par2.test.ts plus synthetische Robustheitstests (laufen auch ohne par2-Binary).
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;

use md5::{Digest, Md5};
use nb_par2::{deobfuscate, is_par2_file, md5_first_16k, parse_par2, parse_par2_file, release_base, safe_rename};
use regex::Regex;

fn par2_bin() -> Option<PathBuf> {
    if let Some(p) = std::env::var_os("NEOBINZ_TEST_PAR2") {
        let p = PathBuf::from(p);
        return p.is_file().then_some(p);
    }
    if cfg!(windows) {
        let p = PathBuf::from(windows_path(concat!(env!("CARGO_MANIFEST_DIR"), "/../../../tools/par2/par2.exe")));
        return p.is_file().then_some(p);
    }
    std::env::split_paths(&std::env::var_os("PATH").unwrap_or_default())
        .map(|d| d.join("par2"))
        .find(|p| p.is_file())
}

macro_rules! need_par2 {
    () => {
        match par2_bin() {
            Some(p) => p,
            None => {
                eprintln!("übersprungen: par2-Binary fehlt");
                return;
            }
        }
    };
}

fn md5_hex(b: &[u8]) -> String {
    hex::encode(Md5::digest(b))
}

fn random_bytes(n: usize) -> Vec<u8> {
    let mut b = vec![0u8; n];
    rand::fill(&mut b[..]);
    b
}

fn names(dir: &Path) -> Vec<String> {
    let mut v: Vec<String> = fs::read_dir(dir).unwrap().map(|e| e.unwrap().file_name().into_string().unwrap()).collect();
    v.sort();
    v
}

/// Legt Datendateien + par2-Satz (Index + Volumes) in einem neuen Ordner an.
fn make_set(par2: &Path, redundancy: u32) -> (tempfile::TempDir, Vec<(String, Vec<u8>)>) {
    let dir = tempfile::Builder::new().prefix("neobinz-par2-").tempdir().unwrap();
    let data = vec![
        ("Release.Name.mkv".to_string(), random_bytes(300_000)),
        ("readme.nfo".to_string(), random_bytes(5_000)),
    ];
    for (n, b) in &data {
        fs::write(dir.path().join(n), b).unwrap();
    }
    let out = Command::new(par2)
        .args(["c", "-q", "-s20000", &format!("-r{redundancy}"), "--", "Release.Name.par2"])
        .args(data.iter().map(|(n, _)| n.as_str()))
        .current_dir(dir.path())
        .output()
        .unwrap();
    assert!(out.status.success(), "par2 create fehlgeschlagen: {}{}", String::from_utf8_lossy(&out.stdout), String::from_utf8_lossy(&out.stderr));
    (dir, data)
}

// ------------------------------------------------------------ parsePar2 (echtes par2)

#[test]
fn liest_index_und_volume_dateien() {
    let par2 = need_par2!();
    let (dir, data) = make_set(&par2, 30);
    let files = names(dir.path());
    let index = files.iter().find(|f| f.eq_ignore_ascii_case("Release.Name.par2")).unwrap();
    let vol_re = Regex::new(r"(?i)\.vol\d+\+\d+\.par2$").unwrap();
    let vol = files.iter().find(|f| vol_re.is_match(f)).unwrap();
    let info = parse_par2(&fs::read(dir.path().join(index)).unwrap());
    assert!(info.is_par2);
    assert_eq!(info.set_id.len(), 32);
    assert_eq!(info.recovery_blocks, 0);
    let mut got: Vec<&str> = info.files.iter().map(|f| f.name.as_str()).collect();
    got.sort();
    assert_eq!(got, vec!["Release.Name.mkv", "readme.nfo"]);
    let mkv = info.files.iter().find(|f| f.name == "Release.Name.mkv").unwrap();
    assert_eq!(mkv.size, data[0].1.len() as u64);
    assert_eq!(mkv.md5_16k, md5_hex(&data[0].1[..16384]));
    let nfo = info.files.iter().find(|f| f.name == "readme.nfo").unwrap();
    assert_eq!(nfo.md5, md5_hex(&data[1].1));
    assert_eq!(nfo.md5_16k, md5_hex(&data[1].1)); // kleiner als 16 KiB
    let vinfo = parse_par2(&fs::read(dir.path().join(vol)).unwrap());
    assert!(vinfo.recovery_blocks > 0);
    assert_eq!(vinfo.set_id, info.set_id);
    // parse_par2_file liefert dasselbe plus Exponent
    let finfo = parse_par2_file(&dir.path().join(vol)).unwrap();
    assert_eq!(finfo.info, vinfo);
    assert!(finfo.first_exponent.is_some());
    assert!(is_par2_file(&dir.path().join(index)));
    assert!(!is_par2_file(&dir.path().join("readme.nfo")));
}

#[test]
fn ist_tolerant_gegenueber_muell_kaputten_paketen_und_abschneiden() {
    let par2 = need_par2!();
    let (dir, _) = make_set(&par2, 30);
    let index = names(dir.path()).into_iter().find(|f| f.eq_ignore_ascii_case("Release.Name.par2")).unwrap();
    let buf = fs::read(dir.path().join(index)).unwrap();
    let mut damaged = buf.clone();
    damaged[100] ^= 0xff; // erstes Paket: MD5 stimmt nicht mehr
    let mut with_garbage = random_bytes(777);
    with_garbage.extend_from_slice(&damaged);
    with_garbage.extend_from_slice(&random_bytes(33));
    let info = parse_par2(&with_garbage);
    assert!(info.is_par2);
    assert!(!info.files.is_empty(), "mindestens ein unbeschädigtes FileDesc-Paket wird gefunden");
    // abgeschnitten
    let _ = parse_par2(&buf[..buf.len() / 2]);
    // kein par2
    let none = parse_par2(&random_bytes(500));
    assert!(!none.is_par2);
    assert!(none.files.is_empty());
    assert!(!parse_par2(&[]).is_par2);
}

// ------------------------------------------------------------ deobfuscate (echtes par2)

#[test]
fn stellt_namen_aus_par2_wieder_her_auch_fuer_verschleierte_par2() {
    let par2 = need_par2!();
    let (dir, data) = make_set(&par2, 30);
    let d = dir.path();
    let original = names(d);
    let hex = || nb_core::config::random_hex(16);
    for f in &original {
        let is_par = f.to_lowercase().ends_with(".par2");
        let h = if f == "Release.Name.mkv" || f == "readme.nfo" {
            hex()
        } else if is_par && f.to_lowercase().contains("vol") {
            hex() + ".par2"
        } else {
            hex()
        };
        fs::rename(d.join(f), d.join(h)).unwrap();
    }
    let mut logs: Vec<String> = Vec::new();
    let renames = deobfuscate(d, &mut |m| logs.push(m.to_string())).unwrap();
    assert!(renames.len() >= 2);
    let after = names(d);
    assert!(after.contains(&"Release.Name.mkv".to_string()));
    assert!(after.contains(&"readme.nfo".to_string()));
    assert!(after.contains(&"Release.Name.par2".to_string()), "index-par2 fehlt: {}", after.join(","));
    let vol_re = Regex::new(r"^Release\.Name\.vol\d+\+\d+\.par2$").unwrap();
    assert!(after.iter().any(|f| vol_re.is_match(f)), "vol-par2 fehlt: {}", after.join(","));
    assert_eq!(fs::read(d.join("Release.Name.mkv")).unwrap(), data[0].1);
    assert_eq!(after.len(), original.len());
    // zweiter Lauf: nichts mehr zu tun
    assert!(deobfuscate(d, &mut |_| {}).unwrap().is_empty());
}

#[test]
fn ueberschreibt_nie_eine_vorhandene_andere_datei() {
    let par2 = need_par2!();
    let (dir, data) = make_set(&par2, 30);
    let d = dir.path();
    for f in names(d) {
        if f.to_lowercase().ends_with(".par2") && f != "Release.Name.par2" {
            fs::remove_file(d.join(f)).unwrap();
        }
    }
    fs::rename(d.join("readme.nfo"), d.join("abcdef0123456789")).unwrap();
    let other = b"anderer Inhalt".to_vec();
    fs::write(d.join("readme.nfo"), &other).unwrap(); // Ziel belegt, aber andere Datei
    let renames = deobfuscate(d, &mut |_| {}).unwrap();
    assert!(!renames.iter().any(|r| r.from == "abcdef0123456789"));
    assert_eq!(fs::read(d.join("readme.nfo")).unwrap(), other);
    assert_eq!(fs::read(d.join("abcdef0123456789")).unwrap(), data[1].1);
}

#[test]
fn benennt_reine_gross_klein_unterschiede_um() {
    let par2 = need_par2!();
    let (dir, _) = make_set(&par2, 30);
    let d = dir.path();
    fs::rename(d.join("Release.Name.mkv"), d.join("release.name.MKV")).unwrap();
    let renames = deobfuscate(d, &mut |_| {}).unwrap();
    assert!(renames.iter().any(|r| r.to == "Release.Name.mkv"));
    assert!(names(d).contains(&"Release.Name.mkv".to_string()));
}

#[test]
fn macht_ohne_par2_nichts() {
    let dir = tempfile::tempdir().unwrap();
    fs::write(dir.path().join("x.bin"), random_bytes(100)).unwrap();
    assert!(deobfuscate(dir.path(), &mut |_| {}).unwrap().is_empty());
}

// ------------------------------------------------------------ Hilfsfunktionen

#[test]
fn release_base_wie_ts() {
    assert_eq!(release_base("Film.2020.mkv"), "Film.2020");
    assert_eq!(release_base("abc.part01.rar"), "abc");
    assert_eq!(release_base("abc.7z.001"), "abc");
    assert_eq!(release_base(".mkv"), ".mkv");
}

#[test]
fn safe_rename_case_only_und_kollision() {
    let dir = tempfile::tempdir().unwrap();
    let d = dir.path();
    fs::write(d.join("Abc.txt"), "a").unwrap();
    assert!(safe_rename(d, "Abc.txt", "abc.txt").unwrap());
    assert!(names(d).contains(&"abc.txt".to_string()));
    fs::write(d.join("zzz.txt"), "z").unwrap();
    assert!(!safe_rename(d, "zzz.txt", "abc.txt").unwrap());
    assert_eq!(fs::read_to_string(d.join("abc.txt")).unwrap(), "a");
    assert!(!safe_rename(d, "abc.txt", "abc.txt").unwrap());
}

#[test]
fn md5_first_16k_liest_kopf_und_groesse() {
    let dir = tempfile::tempdir().unwrap();
    let big = random_bytes(40_000);
    fs::write(dir.path().join("big"), &big).unwrap();
    let h = md5_first_16k(&dir.path().join("big")).unwrap();
    assert_eq!(h.size, 40_000);
    assert_eq!(h.md5, md5_hex(&big[..16384]));
    assert!(md5_first_16k(&dir.path().join("fehlt")).is_err());
}

// ------------------------------------------------------------ synthetische par2-Daten (ohne Binary)

const MAGIC: &[u8] = b"PAR2\0PKT";
const T_FILEDESC: &[u8; 16] = b"PAR 2.0\0FileDesc";
const T_MAIN: &[u8; 16] = b"PAR 2.0\0Main\0\0\0\0";
const T_RECV: &[u8; 16] = b"PAR 2.0\0RecvSlic";
const T_CREATOR: &[u8; 16] = b"PAR 2.0\0Creator\0";

fn packet(set_id: &[u8; 16], ptype: &[u8; 16], body: &[u8]) -> Vec<u8> {
    let mut body = body.to_vec();
    while !body.len().is_multiple_of(4) {
        body.push(0);
    }
    let mut h = Md5::new();
    h.update(set_id);
    h.update(ptype);
    h.update(&body);
    let mut p = MAGIC.to_vec();
    p.extend_from_slice(&((64 + body.len()) as u64).to_le_bytes());
    p.extend_from_slice(&h.finalize());
    p.extend_from_slice(set_id);
    p.extend_from_slice(ptype);
    p.extend_from_slice(&body);
    p
}

fn filedesc(file_id: u8, name: &[u8], data: &[u8]) -> Vec<u8> {
    let mut b = vec![file_id; 16];
    b.extend_from_slice(&Md5::digest(data));
    b.extend_from_slice(&Md5::digest(&data[..data.len().min(16384)]));
    b.extend_from_slice(&(data.len() as u64).to_le_bytes());
    b.extend_from_slice(name);
    b
}

fn recv(exponent: u32, n: usize) -> Vec<u8> {
    let mut b = exponent.to_le_bytes().to_vec();
    b.extend(std::iter::repeat_n(0xabu8, n));
    b
}

const SET: [u8; 16] = [7u8; 16];

fn synthetic_index(files: &[(u8, &[u8], &[u8])]) -> Vec<u8> {
    let mut out = packet(&SET, T_MAIN, &[0u8; 12]);
    for (id, name, data) in files {
        out.extend(packet(&SET, T_FILEDESC, &filedesc(*id, name, data)));
    }
    out.extend(packet(&SET, T_CREATOR, b"NeoBinz-Test"));
    out
}

#[test]
fn synthetisch_filedesc_main_recv() {
    let a = random_bytes(20_000);
    let b = random_bytes(100);
    let mut buf = synthetic_index(&[(1, b"a.mkv", &a), (2, b"b.nfo", &b)]);
    // doppeltes FileDesc wird nur einmal gezählt
    buf.extend(packet(&SET, T_FILEDESC, &filedesc(1, b"a.mkv", &a)));
    let info = parse_par2(&buf);
    assert!(info.is_par2);
    assert_eq!(info.set_id, hex::encode(SET));
    assert_eq!(info.files.len(), 2);
    assert_eq!(info.files[0].name, "a.mkv");
    assert_eq!(info.files[0].size, 20_000);
    assert_eq!(info.files[0].md5, md5_hex(&a));
    assert_eq!(info.files[0].md5_16k, md5_hex(&a[..16384]));
    assert_eq!(info.files[1].name, "b.nfo"); // Null-Auffüllung entfernt
    assert_eq!(info.recovery_blocks, 0);

    let mut vol = recv(5, 64);
    vol = packet(&SET, T_RECV, &vol);
    vol.extend(packet(&SET, T_RECV, &recv(6, 64)));
    vol.extend(synthetic_index(&[(1, b"a.mkv", &a)]));
    let dir = tempfile::tempdir().unwrap();
    let p = dir.path().join("x.vol05+02.par2");
    fs::write(&p, &vol).unwrap();
    let fi = parse_par2_file(&p).unwrap();
    assert_eq!(fi.info.recovery_blocks, 2);
    assert_eq!(fi.first_exponent, Some(5));
    assert_eq!(fi.info.files.len(), 1);
    assert_eq!(fi.info, parse_par2(&vol));
    assert!(parse_par2_file(&dir.path().join("fehlt.par2")).is_err());
}

#[test]
fn synthetisch_latin1_name() {
    let a = random_bytes(10);
    let info = parse_par2(&synthetic_index(&[(1, b"K\xe4se.txt", &a)]));
    assert_eq!(info.files[0].name, "Käse.txt");
    let info = parse_par2(&synthetic_index(&[(1, "Käse.txt".as_bytes(), &a)]));
    assert_eq!(info.files[0].name, "Käse.txt");
}

#[test]
fn synthetisch_kaputte_header_ohne_panik() {
    // riesige Länge, ungerade Länge, zu kurze Länge, Länge über Dateiende
    for len in [u64::MAX, u64::MAX - 63, 65, 8, 0, 1 << 40, 68] {
        let mut b = MAGIC.to_vec();
        b.extend_from_slice(&len.to_le_bytes());
        b.extend_from_slice(&[0u8; 48]);
        let info = parse_par2(&b);
        assert!(!info.is_par2, "len {len}");
    }
    // RecvSlic ohne Exponent (Länge genau 64)
    let mut b = MAGIC.to_vec();
    b.extend_from_slice(&64u64.to_le_bytes());
    b.extend_from_slice(&[0u8; 32]);
    b.extend_from_slice(T_RECV);
    assert!(!parse_par2(&b).is_par2);
    // FileDesc mit zu kurzem Körper: Paket gültig, aber kein Eintrag
    let info = parse_par2(&packet(&SET, T_FILEDESC, &[1u8; 20]));
    assert!(info.is_par2);
    assert!(info.files.is_empty());
    // nur Magic
    assert!(!parse_par2(MAGIC).is_par2);
    assert!(!parse_par2(&MAGIC[..5]).is_par2);
}

#[test]
fn synthetisch_jedes_abschneiden_und_bitkippen_ohne_panik() {
    let a = random_bytes(3000);
    let mut buf = synthetic_index(&[(1, b"a.bin", &a), (2, b"b.bin", &a[..10])]);
    buf.extend(packet(&SET, T_RECV, &recv(0, 128)));
    for cut in 0..=buf.len() {
        let _ = parse_par2(&buf[..cut]);
        let _ = parse_par2(&buf[cut..]);
    }
    for i in (0..buf.len()).step_by(3) {
        let mut d = buf.clone();
        d[i] ^= 0x5a;
        let info = parse_par2(&d);
        assert!(info.files.len() <= 2);
    }
    // Magic mitten in Zufallsdaten, an Chunk-Grenze (64 KiB)
    let mut big = random_bytes(64 * 1024 - 3);
    big.extend_from_slice(&buf);
    big.extend(random_bytes(1000));
    assert_eq!(parse_par2(&big).files.len(), 2);
    let dir = tempfile::tempdir().unwrap();
    fs::write(dir.path().join("big"), &big).unwrap();
    assert_eq!(parse_par2_file(&dir.path().join("big")).unwrap().info.files.len(), 2);
}

#[test]
fn synthetisch_deobfuskiert_ohne_binary() {
    let dir = tempfile::tempdir().unwrap();
    let d = dir.path();
    let mkv = random_bytes(50_000);
    let nfo = random_bytes(500);
    fs::write(d.join("0123456789abcdef0123"), &mkv).unwrap();
    fs::write(d.join("fedcba9876543210fedc"), &nfo).unwrap();
    fs::write(d.join("aaaaaaaaaaaaaaaaaaaaaaaa"), synthetic_index(&[(1, b"Show.S01E01.mkv", &mkv), (2, b"../Show.S01E01.nfo", &nfo)])).unwrap();
    let mut vol = packet(&SET, T_RECV, &recv(0, 64));
    vol.extend(packet(&SET, T_RECV, &recv(1, 64)));
    vol.extend(synthetic_index(&[(1, b"Show.S01E01.mkv", &mkv)]));
    fs::write(d.join("bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb.par2"), &vol).unwrap();
    let mut logs = Vec::new();
    let r = deobfuscate(d, &mut |m| logs.push(m.to_string())).unwrap();
    assert_eq!(r.len(), 4, "{logs:?}");
    // Pfadanteile aus par2-Namen werden entfernt
    assert_eq!(
        names(d),
        vec!["Show.S01E01.mkv", "Show.S01E01.nfo", "Show.S01E01.par2", "Show.S01E01.vol00+02.par2"]
    );
    assert_eq!(fs::read(d.join("Show.S01E01.mkv")).unwrap(), mkv);
    assert!(logs.iter().any(|l| l.starts_with("Umbenannt: ")));
    assert!(logs.iter().any(|l| l.starts_with("par2 umbenannt: ")));
    assert!(deobfuscate(d, &mut |_| {}).unwrap().is_empty());
}

/// Beim Bauen in WSL ist CARGO_MANIFEST_DIR ein /mnt/c/…-Pfad; das Windows-Testprogramm braucht C:\….
fn windows_path(p: &str) -> String {
    let b = p.as_bytes();
    if cfg!(windows) && p.starts_with("/mnt/") && b.len() > 6 && b[5].is_ascii_alphabetic() && b[6] == b'/' {
        return format!("{}:{}", (b[5] as char).to_ascii_uppercase(), p[6..].replace('/', "\\"));
    }
    p.to_string()
}
