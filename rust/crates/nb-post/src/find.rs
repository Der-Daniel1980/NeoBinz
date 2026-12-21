//! Werkzeuge (par2, 7-Zip, unrar) finden.
use std::path::{Path, PathBuf};

use nb_core::{FoundTools, ToolPaths};

fn is_file(p: &Path) -> bool {
    std::fs::metadata(p).map(|m| m.is_file()).unwrap_or(false)
}

#[cfg(unix)]
fn is_executable(p: &Path) -> bool {
    use std::os::unix::ffi::OsStrExt;
    if !is_file(p) {
        return false;
    }
    let Ok(c) = std::ffi::CString::new(p.as_os_str().as_bytes()) else { return false };
    // SAFETY: gültiger, nullterminierter Pfad.
    unsafe { libc::access(c.as_ptr(), libc::X_OK) == 0 }
}

#[cfg(not(unix))]
fn is_executable(p: &Path) -> bool {
    is_file(p)
}

fn search_dirs(names: &[&str], dirs: &[PathBuf]) -> Option<PathBuf> {
    let exts: &[&str] = if cfg!(windows) { &[".exe", ".com", ""] } else { &[""] };
    for d in dirs {
        if d.as_os_str().is_empty() {
            continue;
        }
        for n in names {
            for e in exts {
                let p = d.join(format!("{n}{e}"));
                if is_executable(&p) {
                    return Some(p);
                }
            }
        }
    }
    None
}

fn path_dirs() -> Vec<PathBuf> {
    let Some(path) = std::env::var_os("PATH") else { return Vec::new() };
    std::env::split_paths(&path)
        .filter_map(|p| {
            let s = p.to_string_lossy();
            let t = s.trim().trim_start_matches('"').trim_end_matches('"');
            (!t.is_empty()).then(|| PathBuf::from(t))
        })
        .collect()
}

fn to_string(p: PathBuf) -> Option<String> {
    p.into_os_string().into_string().ok()
}

/// Sucht die Werkzeuge: zuerst der konfigurierte Pfad (Datei oder Ordner), dann die mitgelieferten
/// unter `app_dir/tools` (`tools\par2\par2.exe`, `tools\7zip\7z.exe` …), dann PATH, dann die üblichen
/// Installationsorte (Program Files bzw. /usr/bin …).
pub fn find_tools(paths: &ToolPaths, app_dir: &Path) -> FoundTools {
    let bundled = app_dir.join("tools");
    let bundled_dirs: Vec<PathBuf> = vec![
        bundled.clone(),
        bundled.join("par2"),
        bundled.join("7zip"),
        bundled.join("7z"),
        bundled.join("unrar"),
    ];
    let pf: Vec<PathBuf> = ["ProgramFiles", "ProgramFiles(x86)", "ProgramW6432"]
        .iter()
        .filter_map(std::env::var_os)
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
        .collect();
    let unix_extra: Vec<PathBuf> = if cfg!(windows) {
        Vec::new()
    } else {
        // Homebrew unter Linux (z. B. Bazzite) liegt nicht im PATH, wenn NeoBinz aus dem Menü startet
        let mut v: Vec<PathBuf> = ["/usr/local/bin", "/usr/bin", "/opt/homebrew/bin", "/home/linuxbrew/.linuxbrew/bin", "/snap/bin"].iter().map(PathBuf::from).collect();
        if let Some(h) = std::env::var_os("HOME").filter(|h| !h.is_empty()) {
            v.push(PathBuf::from(h).join(".linuxbrew").join("bin"));
        }
        v
    };
    let path = path_dirs();

    let one = |configured: &str, names: &[&str], extra: Vec<PathBuf>| -> Option<String> {
        let c = configured.trim();
        if !c.is_empty() {
            let cp = PathBuf::from(c);
            if is_file(&cp) {
                return Some(c.to_string());
            }
            // Konfigurierter Ordner statt Datei?
            if let Some(p) = search_dirs(names, std::slice::from_ref(&cp)) {
                return to_string(p);
            }
        }
        search_dirs(names, &bundled_dirs)
            .or_else(|| search_dirs(names, &path))
            .or_else(|| search_dirs(names, &extra))
            .and_then(to_string)
    };

    let with_pf = |subs: &[&str]| -> Vec<PathBuf> {
        let mut v: Vec<PathBuf> = Vec::new();
        for s in subs {
            v.extend(pf.iter().map(|p| p.join(s)));
        }
        v.extend(unix_extra.iter().cloned());
        v
    };

    FoundTools {
        par2: one(&paths.par2, &["par2", "par2cmdline-turbo", "par2cmdline"], with_pf(&["par2cmdline", "par2cmdline-turbo"])),
        seven_zip: one(&paths.seven_zip, &["7z", "7zz", "7za", "7zr"], with_pf(&["7-Zip"])),
        unrar: one(&paths.unrar, &["unrar", "UnRAR", "unrar-free"], with_pf(&["WinRAR"])),
    }
}
