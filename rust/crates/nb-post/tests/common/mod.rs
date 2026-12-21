//! Gemeinsame Helfer der nb-post-Tests.
#![allow(dead_code)]
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use nb_core::{PostConfig, PostJob, PostStage};
use nb_post::{PostHooks, PostProgress};

fn on_path(names: &[&str]) -> Option<String> {
    let path = std::env::var_os("PATH")?;
    for d in std::env::split_paths(&path) {
        for n in names {
            let p = d.join(n);
            if p.is_file() {
                return p.into_os_string().into_string().ok();
            }
        }
    }
    None
}

/// par2-Binary für Tests (NEOBINZ_TEST_PAR2, sonst tools\par2\par2.exe bzw. par2 aus PATH).
pub fn par2_bin() -> Option<String> {
    if let Some(p) = std::env::var_os("NEOBINZ_TEST_PAR2") {
        return Path::new(&p).is_file().then(|| p.to_string_lossy().into_owned());
    }
    if cfg!(windows) {
        let p = windows_path(concat!(env!("CARGO_MANIFEST_DIR"), "/../../../tools/par2/par2.exe"));
        return Path::new(&p).is_file().then_some(p);
    }
    on_path(&["par2"])
}

/// 7-Zip für Tests (NEOBINZ_TEST_7Z, sonst Program Files bzw. 7zz/7z aus PATH).
pub fn seven_zip_bin() -> Option<String> {
    if let Some(p) = std::env::var_os("NEOBINZ_TEST_7Z") {
        return Path::new(&p).is_file().then(|| p.to_string_lossy().into_owned());
    }
    if cfg!(windows) {
        let p = r"C:\Program Files\7-Zip\7z.exe";
        return Path::new(p).is_file().then(|| p.to_string());
    }
    on_path(&["7zz", "7z"])
}

pub fn random_bytes(n: usize) -> Vec<u8> {
    let mut b = vec![0u8; n];
    rand::fill(&mut b[..]);
    b
}

/// Dateinamen eines Ordners, sortiert.
pub fn names(dir: impl AsRef<Path>) -> Vec<String> {
    let mut v: Vec<String> = fs::read_dir(dir.as_ref())
        .map(|r| r.filter_map(|e| e.ok()?.file_name().into_string().ok()).collect())
        .unwrap_or_default();
    v.sort();
    v
}

pub fn base_cfg() -> PostConfig {
    PostConfig {
        par2: true,
        extract: true,
        delete_archives: true,
        delete_par2: true,
        cleanup_all: false,
        strip_root_folder: true,
        script: String::new(),
    }
}

/// Legt `root/dl` mit den Dateien an; Ziel ist `root/out`.
pub fn job(files: &[(&str, &[u8])]) -> (tempfile::TempDir, PostJob) {
    let root = tempfile::Builder::new().prefix("neobinz-pp-").tempdir().unwrap();
    let dir = root.path().join("dl");
    fs::create_dir(&dir).unwrap();
    for (n, c) in files {
        fs::write(dir.join(n), c).unwrap();
    }
    let j = PostJob {
        id: "j1".into(),
        name: "Testjob".into(),
        dir: s(&dir),
        target_dir: s(&root.path().join("out")),
        password: None,
        verified_files: Vec::new(),
        unfinished_files: false,
        missing_articles: false,
    };
    (root, j)
}

pub fn s(p: &Path) -> String {
    p.to_string_lossy().into_owned()
}

pub fn p(s: &str) -> PathBuf {
    PathBuf::from(s)
}

/// Sammelt Protokoll, Stufen und Fortschritt.
#[derive(Clone, Default)]
pub struct Rec {
    pub logs: Arc<Mutex<Vec<String>>>,
    pub stages: Arc<Mutex<Vec<PostStage>>>,
    pub progress: Arc<Mutex<Vec<PostProgress>>>,
}

impl Rec {
    pub fn hooks(&self) -> PostHooks {
        let (l, st, pr) = (self.logs.clone(), self.stages.clone(), self.progress.clone());
        PostHooks::new()
            .on_log(move |m| l.lock().unwrap().push(m.to_string()))
            .on_stage(move |x| st.lock().unwrap().push(x))
            .on_progress(move |x| pr.lock().unwrap().push(x))
    }
    pub fn logs(&self) -> Vec<String> {
        self.logs.lock().unwrap().clone()
    }
    pub fn stages(&self) -> Vec<PostStage> {
        self.stages.lock().unwrap().clone()
    }
    pub fn progress(&self) -> Vec<PostProgress> {
        self.progress.lock().unwrap().clone()
    }
}

/// Beim Bauen in WSL ist CARGO_MANIFEST_DIR ein /mnt/c/…-Pfad; das Windows-Testprogramm braucht C:\….
fn windows_path(p: &str) -> String {
    let b = p.as_bytes();
    if cfg!(windows) && p.starts_with("/mnt/") && b.len() > 6 && b[5].is_ascii_alphabetic() && b[6] == b'/' {
        return format!("{}:{}", (b[5] as char).to_ascii_uppercase(), p[6..].replace('/', "\\"));
    }
    p.to_string()
}
