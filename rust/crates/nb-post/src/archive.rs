//! Archive erkennen und entpacken, Path-Traversal-Schutz, Wurzelordner entfernen.
use std::fs;
use std::io;
use std::path::{MAIN_SEPARATOR, Path, PathBuf};
use std::sync::{Arc, LazyLock};

use nb_core::FoundTools;
use regex::Regex;

use crate::cancel::CancelFlag;
use crate::tool::{LogFn, OutputFn, RunOpts, percent_in, run_tool};

/// Fortschritt in Prozent (0–100).
pub type PctFn = Arc<dyn Fn(f64) + Send + Sync>;

static RE_PART1: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\.part0*1\.rar$").unwrap());
static RE_PARTN: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\.part[0-9]+\.rar$").unwrap());
static RE_RAR: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\.rar$").unwrap());
static RE_7Z: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\.7z(\.0*1)?$").unwrap());
static RE_ZIP: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\.zip(\.0*1)?$").unwrap());

/// Liefert die ersten Volumes aller erkannten Archive (Reihenfolge wie Eingabe, ohne Duplikate).
pub fn find_first_volumes(file_names: &[String]) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for n in file_names {
        let l = n.to_lowercase();
        let first = if RE_PART1.is_match(&l) {
            true
        } else if RE_PARTN.is_match(&l) {
            false
        } else {
            RE_RAR.is_match(&l) || RE_7Z.is_match(&l) || RE_ZIP.is_match(&l)
        };
        if first && !out.contains(n) {
            out.push(n.clone());
        }
    }
    out
}

static RE_V_PART1: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^(.*)\.part0*1\.rar$").unwrap());
static RE_V_RAR: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^(.*)\.rar$").unwrap());
static RE_V_7Z: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^(.*\.7z)(\.0*1)?$").unwrap());
static RE_V_ZIP: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^(.*\.zip)(\.0*1)?$").unwrap());

/// Alle Dateien, die zu dem Archiv mit dem ersten Volume `first` gehören.
pub fn volumes_of(first: &str, file_names: &[String]) -> Vec<String> {
    let l = first.to_lowercase();
    let cap = |re: &Regex| re.captures(&l).and_then(|m| m.get(1)).map(|g| regex::escape(g.as_str()));
    let pattern = if let Some(b) = cap(&RE_V_PART1) {
        format!(r"^{b}(\.part[0-9]+\.rar|\.rar|\.r[0-9]{{2,}})$")
    } else if let Some(b) = cap(&RE_V_RAR) {
        format!(r"^{b}(\.rar|\.r[0-9]{{2,}}|\.part[0-9]+\.rar)$")
    } else if let Some(b) = cap(&RE_V_7Z).or_else(|| cap(&RE_V_ZIP)) {
        format!(r"^{b}(\.[0-9]+)?$")
    } else {
        return vec![first.to_string()];
    };
    let Ok(re) = Regex::new(&pattern) else { return vec![first.to_string()] };
    file_names.iter().filter(|n| re.is_match(&n.to_lowercase())).cloned().collect()
}

/// Einträge eines Ordners, sortiert (wie Node unter Linux).
pub(crate) fn read_dir_sorted(d: &Path) -> io::Result<Vec<(String, fs::FileType)>> {
    let mut out = Vec::new();
    for e in fs::read_dir(d)? {
        let Ok(e) = e else { continue };
        let Ok(ft) = e.file_type() else { continue };
        let Ok(name) = e.file_name().into_string() else { continue };
        out.push((name, ft));
    }
    out.sort_by(|a, b| a.0.cmp(&b.0));
    Ok(out)
}

/// Alle Nicht-Ordner unterhalb von `root` (rekursiv, Symlinks werden nicht verfolgt).
pub(crate) fn list_files_recursive(root: &Path) -> Vec<PathBuf> {
    fn walk(d: &Path, out: &mut Vec<PathBuf>) {
        let Ok(entries) = read_dir_sorted(d) else { return };
        for (name, ft) in entries {
            let p = d.join(name);
            if ft.is_dir() {
                walk(&p, out);
            } else {
                out.push(p);
            }
        }
    }
    let mut out = Vec::new();
    walk(root, &mut out);
    out
}

/// Path-Traversal-Schutz: jeder Eintrag unter `target_dir` muss real innerhalb von `target_dir` liegen
/// (Symlinks/Junctions werden aufgelöst). Verstöße werden gelöscht und geloggt.
pub fn remove_escaping_entries(target_dir: &Path, log: &dyn Fn(&str)) -> Vec<PathBuf> {
    fn walk(d: &Path, root_real: &Path, bad: &mut Vec<PathBuf>, log: &dyn Fn(&str)) {
        let Ok(entries) = read_dir_sorted(d) else { return };
        for (name, _) in entries {
            let p = d.join(name);
            let real = fs::canonicalize(&p).ok();
            let Ok(st) = fs::symlink_metadata(&p) else { continue };
            let is_link = st.file_type().is_symlink();
            let inside = real.as_deref().is_some_and(|r| r.starts_with(root_real));
            if is_link || !inside {
                log(&format!("Sicherheitswarnung: unzulässiger Pfad aus Archiv entfernt: {}", p.display()));
                // Symlink/Junction nur selbst entfernen, niemals das Ziel
                if is_link {
                    if fs::remove_file(&p).is_err() {
                        let _ = fs::remove_dir(&p);
                    }
                } else if st.is_dir() {
                    let _ = fs::remove_dir_all(&p);
                } else {
                    let _ = fs::remove_file(&p);
                }
                bad.push(p);
                continue;
            }
            if st.is_dir() {
                walk(&p, root_real, bad, log);
            }
        }
    }
    let mut bad = Vec::new();
    let Ok(root_real) = fs::canonicalize(target_dir) else { return bad };
    walk(target_dir, &root_real, &mut bad, log);
    bad
}

/// Enthält der Zielordner genau einen Ordner, wird dessen Inhalt eine Ebene hochgezogen.
pub(crate) fn strip_root(target_dir: &Path, log: &dyn Fn(&str)) -> io::Result<bool> {
    let entries = read_dir_sorted(target_dir)?;
    if entries.len() != 1 || !entries[0].1.is_dir() {
        return Ok(false);
    }
    let name = entries[0].0.clone();
    let root = target_dir.join(&name);
    let tmp = target_dir.join(format!(".neobinz-strip-{}", nb_core::config::random_hex(4)));
    fs::rename(&root, &tmp)?;
    for (e, _) in read_dir_sorted(&tmp)? {
        fs::rename(tmp.join(&e), target_dir.join(&e))?;
    }
    let _ = fs::remove_dir_all(&tmp);
    log(&format!("Wurzelordner entfernt: {name}"));
    Ok(true)
}

static WRONG_PW: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)wrong password|incorrect password|password is incorrect|falsches passwort|enter password").unwrap()
});
static RE_IS_RAR: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)\.(rar|r[0-9]{2,})$").unwrap());

/// Ergebnis eines Entpackversuchs.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ExtractAttempt {
    pub ok: bool,
    pub wrong_password: bool,
    pub detail: String,
}

fn tail(s: &str) -> String {
    let lines: Vec<&str> = s.lines().map(str::trim).filter(|l| !l.is_empty()).collect();
    let start = lines.len().saturating_sub(2);
    lines[start..].join(" | ").chars().take(300).collect()
}

/// Entpackt ein Archiv mit 7-Zip (für RAR notfalls unrar) nach `out_dir`. Ohne Passwort wird `-p-`
/// übergeben (keine Rückfrage). `on_pct` bekommt den Fortschritt des Werkzeugs in Prozent.
pub async fn extract_one(
    archive: &Path,
    out_dir: &Path,
    password: Option<&str>,
    tools: &FoundTools,
    log: &LogFn,
    on_pct: Option<PctFn>,
    cancel: &CancelFlag,
) -> io::Result<ExtractAttempt> {
    let on_output = |cb: &Option<PctFn>| -> Option<OutputFn> {
        let cb = cb.clone()?;
        Some(Box::new(move |c: &str| {
            if let Some(v) = percent_in(c) {
                cb(v);
            }
        }))
    };
    fs::create_dir_all(out_dir)?;
    let pw = match password {
        Some(p) if !p.is_empty() => format!("-p{p}"),
        _ => "-p-".to_string(),
    };
    let archive_s = archive.to_string_lossy().into_owned();
    let out_s = out_dir.to_string_lossy().into_owned();
    let mut last =
        ExtractAttempt { ok: false, wrong_password: false, detail: "Kein Entpacker (7-Zip/unrar) gefunden".into() };
    let is_rar = RE_IS_RAR.is_match(&archive_s);

    if let Some(sz) = &tools.seven_zip {
        let args: Vec<String> =
            vec!["x".into(), "-y".into(), "-mmt=on".into(), "-bsp1".into(), pw.clone(), format!("-o{out_s}"), "--".into(), archive_s.clone()];
        let opts = RunOpts {
            label: Some("7z".into()),
            log: Some(log.clone()),
            on_output: on_output(&on_pct),
            cancel: Some(cancel.clone()),
            ..Default::default()
        };
        let r = run_tool(sz, &args, opts).await;
        let wrong = WRONG_PW.is_match(&r.output) && r.code != Some(0);
        if r.error.is_none() && (r.code == Some(0) || r.code == Some(1)) {
            let detail = if r.code == Some(1) { "mit Warnungen" } else { "" };
            return Ok(ExtractAttempt { ok: true, wrong_password: false, detail: detail.into() });
        }
        last = ExtractAttempt { ok: false, wrong_password: wrong, detail: r.error.unwrap_or_else(|| tail(&r.output)) };
        if wrong || cancel.is_cancelled() {
            return Ok(last);
        }
    }
    if let Some(ur) = &tools.unrar
        && (is_rar || tools.seven_zip.is_none())
    {
        let out_arg = if out_s.ends_with(MAIN_SEPARATOR) { out_s.clone() } else { format!("{out_s}{MAIN_SEPARATOR}") };
        let args: Vec<String> = vec!["x".into(), "-y".into(), "-o+".into(), pw, archive_s, out_arg];
        let opts = RunOpts {
            label: Some("unrar".into()),
            log: Some(log.clone()),
            on_output: on_output(&on_pct),
            cancel: Some(cancel.clone()),
            ..Default::default()
        };
        let r = run_tool(ur, &args, opts).await;
        let wrong = WRONG_PW.is_match(&r.output) && r.code != Some(0);
        if r.error.is_none() && r.code == Some(0) {
            return Ok(ExtractAttempt { ok: true, wrong_password: false, detail: String::new() });
        }
        last = ExtractAttempt { ok: false, wrong_password: wrong, detail: r.error.unwrap_or_else(|| tail(&r.output)) };
    }
    Ok(last)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tail_letzte_zwei_zeilen() {
        assert_eq!(tail("a\n\n b \r\nc\n"), "b | c");
        assert_eq!(tail(""), "");
    }
}
