//! Hauptablauf der Nachbearbeitung: Deobfuskierung → par2 prüfen/reparieren → entpacken/verschieben → aufräumen → Skript.
use std::collections::HashSet;
use std::fs;
use std::io;
use std::path::{Component, Path, PathBuf};
use std::sync::{Arc, LazyLock, Mutex};

use nb_core::{FoundTools, PostConfig, PostJob, PostResult, PostStage};
use regex::Regex;
use serde::{Deserialize, Serialize};

use crate::Error;
use crate::archive::{extract_one, find_first_volumes, list_files_recursive, read_dir_sorted, remove_escaping_entries, strip_root, volumes_of};
use crate::cancel::CancelFlag;
use crate::diskspace::volume_info;
use crate::par2tool::{Par2Env, Par2Mode, Par2State, build_par2_args, detect_par2_caps, interpret_par2};
use crate::script::{ScriptVars, run_script};
use crate::tool::{LogFn, RunOpts, par2_progress_parser, run_tool};

/// Fortschrittsmeldung: aktuelle Stufe, Prozent (None = unbestimmt) und Anzeigetext.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PostProgress {
    pub stage: Option<PostStage>,
    pub percent: Option<f64>,
    pub detail: String,
}

type StageFn = Arc<dyn Fn(PostStage) + Send + Sync>;
type ProgressFn = Arc<dyn Fn(PostProgress) + Send + Sync>;

/// Rückmeldungen und Abbruch für [`run_post_process`] (entspricht log/onStage/onProgress im TS-Code).
#[derive(Clone)]
pub struct PostHooks {
    pub log: LogFn,
    pub stage: StageFn,
    pub progress: ProgressFn,
    pub cancel: CancelFlag,
}

impl Default for PostHooks {
    fn default() -> Self {
        Self { log: Arc::new(|_| {}), stage: Arc::new(|_| {}), progress: Arc::new(|_| {}), cancel: CancelFlag::new() }
    }
}

impl PostHooks {
    /// Hooks ohne Rückmeldung.
    pub fn new() -> Self {
        Self::default()
    }
    /// Setzt den Protokoll-Callback.
    pub fn on_log(mut self, f: impl Fn(&str) + Send + Sync + 'static) -> Self {
        self.log = Arc::new(f);
        self
    }
    /// Setzt den Callback für Stufenwechsel.
    pub fn on_stage(mut self, f: impl Fn(PostStage) + Send + Sync + 'static) -> Self {
        self.stage = Arc::new(f);
        self
    }
    /// Setzt den Fortschritts-Callback.
    pub fn on_progress(mut self, f: impl Fn(PostProgress) + Send + Sync + 'static) -> Self {
        self.progress = Arc::new(f);
        self
    }
    /// Setzt das Abbruch-Flag.
    pub fn with_cancel(mut self, c: CancelFlag) -> Self {
        self.cancel = c;
        self
    }
}

#[derive(Clone)]
struct Rep {
    hooks: PostHooks,
    stage: Arc<Mutex<Option<PostStage>>>,
}

impl Rep {
    fn log(&self, m: &str) {
        (self.hooks.log)(m)
    }
    fn stage(&self, s: PostStage) {
        *self.stage.lock().unwrap_or_else(|e| e.into_inner()) = Some(s);
        (self.hooks.stage)(s)
    }
    fn progress(&self, percent: Option<f64>, detail: &str) {
        let stage = *self.stage.lock().unwrap_or_else(|e| e.into_inner());
        (self.hooks.progress)(PostProgress { stage, percent, detail: detail.to_string() })
    }
}

enum Flow {
    Finish(bool, String),
    Cancelled,
}

const IMPOSSIBLE: &str = "Reparatur nicht möglich: zu viele Blöcke fehlen oder sind beschädigt";

static RE_EXT: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\.[A-Za-z0-9]{1,5}$").unwrap());
static RE_VOL: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)\.vol[0-9]+\+[0-9]+\.par2$").unwrap());
static RE_BACKUP: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\.[0-9]+$").unwrap());
static DISK_FULL: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)not enough space|no space left|disk (is )?full|nicht genügend speicher|datenträger ist voll|ENOSPC").unwrap()
});

async fn blocking<T: Send + 'static>(f: impl FnOnce() -> T + Send + 'static) -> Result<T, Error> {
    tokio::task::spawn_blocking(f).await.map_err(|e| Error::Task(e.to_string()))
}

fn fmt_size(n: u64) -> String {
    let u = ["B", "KB", "MB", "GB", "TB"];
    let mut n = n as f64;
    let mut i = 0;
    while n >= 1024.0 && i < u.len() - 1 {
        n /= 1024.0;
        i += 1;
    }
    let s = if i > 0 { format!("{n:.1}") } else { format!("{n:.0}") };
    format!("{} {}", s.replace('.', ","), u[i])
}

/// Klare Meldung, wenn das Entpacken an voller Festplatte gescheitert ist.
fn disk_full_hint(target: &Path, detail: &str) -> Option<String> {
    let vol = volume_info(target);
    let low = vol.is_some_and(|v| v.free < 256 * 1024 * 1024);
    if !DISK_FULL.is_match(detail) && !low {
        return None;
    }
    let free = vol.map(|v| format!(" (nur noch {} frei)", fmt_size(v.free))).unwrap_or_default();
    Some(format!("Entpacken fehlgeschlagen: Festplatte voll{free} – Platz schaffen und „Erneut versuchen“"))
}

fn top_files(dir: &Path) -> io::Result<Vec<String>> {
    Ok(read_dir_sorted(dir)?.into_iter().filter(|(_, ft)| ft.is_file()).map(|(n, _)| n).collect())
}

fn find_par2_files(dir: &Path) -> io::Result<Vec<String>> {
    let mut out = Vec::new();
    for f in top_files(dir)? {
        if f.to_lowercase().ends_with(".par2") || (!RE_EXT.is_match(&f) && nb_par2::is_par2_file(&dir.join(&f))) {
            out.push(f);
        }
    }
    Ok(out)
}

fn pick_main_par2(dir: &Path, par2s: &[String]) -> io::Result<Option<String>> {
    let plain: Vec<&String> = par2s.iter().filter(|f| !RE_VOL.is_match(f)).collect();
    let pool: Vec<&String> = if plain.is_empty() { par2s.iter().collect() } else { plain };
    let mut best: Option<(&String, u64)> = None;
    for f in pool {
        let s = fs::metadata(dir.join(f))?.len();
        if best.is_none_or(|(_, b)| s < b) {
            best = Some((f, s));
        }
    }
    Ok(best.map(|(f, _)| f.clone()))
}

/// true, wenn jede Datei aus dem par2-Index schon mit vollständiger MD5 bestätigt wurde und noch
/// unverändert (gleiche Größe) im Ordner liegt – dann wäre ein par2-Lauf nur ein zweites Lesen aller Daten.
pub fn all_verified_by_md5(dir: &Path, main_par2: &Path, verified: &[String]) -> bool {
    if verified.is_empty() {
        return false;
    }
    let Ok(info) = nb_par2::parse_par2_file(main_par2) else { return false };
    let entries = info.info.files;
    if entries.is_empty() {
        return false;
    }
    let ok: HashSet<String> = verified.iter().map(|n| n.to_lowercase()).collect();
    entries.iter().all(|e| {
        ok.contains(&e.name.to_lowercase()) && fs::metadata(dir.join(&e.name)).is_ok_and(|m| m.len() == e.size)
    })
}

fn normalize(p: &Path) -> PathBuf {
    let abs = std::path::absolute(p).unwrap_or_else(|_| p.to_path_buf());
    let mut out = PathBuf::new();
    for c in abs.components() {
        match c {
            Component::CurDir => {}
            Component::ParentDir => {
                out.pop();
            }
            c => out.push(c.as_os_str()),
        }
    }
    out
}

fn same_path(a: &Path, b: &Path) -> bool {
    let (x, y) = (normalize(a), normalize(b));
    if cfg!(windows) {
        x.to_string_lossy().to_lowercase() == y.to_string_lossy().to_lowercase()
    } else {
        x == y
    }
}

/// Endung wie Node `path.extname`.
fn ext_name(name: &str) -> &str {
    match name.rfind('.') {
        Some(0) | None => "",
        Some(_) if name == ".." => "",
        Some(i) => &name[i..],
    }
}

fn unique_name(dir: &Path, name: &str) -> String {
    if fs::symlink_metadata(dir.join(name)).is_err() {
        return name.to_string();
    }
    let ext = ext_name(name);
    let stem = &name[..name.len() - ext.len()];
    for i in 1..1000 {
        let n = format!("{stem} ({i}){ext}");
        if fs::symlink_metadata(dir.join(&n)).is_err() {
            return n;
        }
    }
    format!("{stem}-{}{ext}", nb_core::config::random_hex(3))
}

fn move_file(from: &Path, to: &Path) -> io::Result<()> {
    match fs::rename(from, to) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == io::ErrorKind::CrossesDevices => {
            fs::copy(from, to)?;
            fs::remove_file(from)
        }
        Err(e) => Err(e),
    }
}

/// Verschiebt `files` aus `dir` nach `target` (freier Name per `unique_name`). Ausgenommen sind par2-Dateien,
/// Sicherungen einer par2-Reparatur (`datei.1` …) und Teildateien (`.neobinz-part`).
/// `None` = abgebrochen, sonst die Anzahl verschobener Dateien.
async fn move_loose_files(
    dir: &Path,
    target: &Path,
    files: &[String],
    par2s: &[String],
    remaining: &[String],
    repair_backups_before: &HashSet<String>,
    cancel: &CancelFlag,
) -> Result<Option<usize>, Error> {
    let mut moved = 0usize;
    for f in files {
        if par2s.contains(f) || f.ends_with(".neobinz-part") {
            continue;
        }
        if !repair_backups_before.is_empty()
            && RE_BACKUP.is_match(f)
            && !repair_backups_before.contains(f)
            && remaining.contains(&RE_BACKUP.replace(f, "").into_owned())
        {
            continue; // par2-Sicherungskopie
        }
        if cancel.is_cancelled() {
            return Ok(None);
        }
        let name = unique_name(target, f);
        let (from, to) = (dir.join(f), target.join(&name));
        blocking(move || move_file(&from, &to)).await??;
        moved += 1;
    }
    Ok(Some(moved))
}

/// Führt die komplette Nachbearbeitung eines Jobs aus. Fehler landen in `PostResult` (ok=false, deutsche
/// Meldung); bei Abbruch über `hooks.cancel` wird das laufende Werkzeug beendet und
/// „Nachbearbeitung abgebrochen“ gemeldet (ohne Skript).
pub async fn run_post_process(job: &PostJob, cfg: &PostConfig, tools: &FoundTools, hooks: PostHooks) -> PostResult {
    let rep = Rep { hooks, stage: Arc::new(Mutex::new(None)) };
    let mut result = PostResult { final_dir: job.dir.clone(), ..Default::default() };
    let flow = match stages(job, cfg, tools, &rep, &mut result).await {
        Ok(f) => f,
        Err(e) => {
            rep.log(&format!("Nachbearbeitung fehlgeschlagen: {e}"));
            Flow::Finish(false, format!("Nachbearbeitung fehlgeschlagen: {e}"))
        }
    };
    let (ok, message) = match flow {
        Flow::Cancelled => {
            result.ok = false;
            result.message = "Nachbearbeitung abgebrochen".into();
            return result;
        }
        Flow::Finish(ok, m) => (ok, m),
    };
    result.ok = ok;
    result.message = message;
    if !cfg.script.trim().is_empty() {
        rep.stage(PostStage::Script);
        let vars = ScriptVars {
            dir: result.final_dir.clone(),
            name: job.name.clone(),
            status: if ok { "ok" } else { "failed" }.into(),
        };
        let (s_ok, note) = run_script(&cfg.script, &vars, &rep.hooks.log, &rep.hooks.cancel).await;
        if !s_ok {
            rep.log(&note);
            result.message.push_str(&format!(" ({note})"));
        }
    }
    result
}

async fn stages(job: &PostJob, cfg: &PostConfig, tools: &FoundTools, rep: &Rep, result: &mut PostResult) -> Result<Flow, Error> {
    let dir = PathBuf::from(&job.dir);
    let target = PathBuf::from(&job.target_dir);
    let cancel = rep.hooks.cancel.clone();
    let mut notes: Vec<String> = Vec::new();
    let mut repair_backups_before: HashSet<String> = HashSet::new();
    macro_rules! check_cancel {
        () => {
            if cancel.is_cancelled() {
                return Ok(Flow::Cancelled);
            }
        };
    }
    let finish = |ok: bool, m: &str| -> Result<Flow, Error> { Ok(Flow::Finish(ok, m.to_string())) };

    if fs::symlink_metadata(&dir).is_err() {
        return finish(false, "Download-Ordner nicht gefunden");
    }
    check_cancel!();

    // 1) Deobfuskierung
    rep.stage(PostStage::Deobfuscate);
    let (d, log) = (dir.clone(), rep.hooks.log.clone());
    match blocking(move || nb_par2::deobfuscate(&d, &mut |m| log(m))).await? {
        Ok(r) => {
            if !r.is_empty() {
                notes.push(format!("{} Datei(en) umbenannt", r.len()));
            }
            result.renamed = r;
        }
        Err(e) => rep.log(&format!("Deobfuskierung fehlgeschlagen: {e}")),
    }
    check_cancel!();

    // 2) par2
    let par2s = find_par2_files(&dir)?;
    let main = pick_main_par2(&dir, &par2s)?;
    if cfg.par2
        && let Some(main) = &main
    {
        if let Some(par2) = &tools.par2 {
            let caps = detect_par2_caps(par2).await;
            rep.log(&format!(
                "par2: {} (Threads: {}, Dateien parallel: {})",
                if caps.version.is_empty() { "Version unbekannt" } else { &caps.version },
                if caps.threads { crate::sys::available_parallelism().to_string() } else { "nein".into() },
                if caps.file_threads { "ja" } else { "nein" }
            ));
            let main_path = dir.join(main);
            let main_s = main_path.to_string_lossy().into_owned();
            if all_verified_by_md5(&dir, &main_path, &job.verified_files) {
                rep.log("par2: alle Dateien wurden schon vollständig per MD5 gegen den par2-Index bestätigt – zweite Prüfung übersprungen");
                notes.push("per MD5 geprüft".into());
                result.par2_verified = true;
            } else {
                rep.stage(PostStage::Verify);
                repair_backups_before = top_files(&dir)?.into_iter().collect();
                let opts = |rep: &Rep| {
                    let rp = rep.clone();
                    RunOpts {
                        cwd: Some(dir.clone()),
                        label: Some("par2".into()),
                        log: Some(rep.hooks.log.clone()),
                        on_output: Some(Box::new(par2_progress_parser(move |p, d| rp.progress(p, d)))),
                        cancel: Some(cancel.clone()),
                        ..Default::default()
                    }
                };
                let v = run_tool(par2, &build_par2_args(&caps, Par2Mode::Verify, &main_s, Par2Env::default()), opts(rep)).await;
                check_cancel!();
                if let Some(e) = &v.error {
                    rep.log(&format!("par2 nicht startbar: {e}"));
                    return finish(false, &format!("par2 nicht startbar: {e}"));
                }
                match interpret_par2(v.code, &v.output).state {
                    Par2State::Ok => {
                        notes.push("par2 geprüft".into());
                        result.par2_verified = true;
                    }
                    Par2State::Impossible => return finish(false, IMPOSSIBLE),
                    _ => {
                        rep.stage(PostStage::Repair);
                        let r = run_tool(par2, &build_par2_args(&caps, Par2Mode::Repair, &main_s, Par2Env::default()), opts(rep)).await;
                        check_cancel!();
                        if r.code != Some(0) {
                            let ro = interpret_par2(r.code, &r.output);
                            let code = r.code.map_or_else(|| "null".to_string(), |c| c.to_string());
                            let msg = if ro.state == Par2State::Impossible {
                                IMPOSSIBLE.to_string()
                            } else {
                                format!("par2-Reparatur fehlgeschlagen (Code {code})")
                            };
                            return finish(false, &msg);
                        }
                        result.repaired = true;
                        result.par2_verified = true;
                        notes.push("repariert".into());
                    }
                }
            }
        } else {
            rep.log("par2 nicht gefunden – Prüfung übersprungen");
            notes.push("par2 nicht gefunden, Prüfung übersprungen".into());
        }
    } else if cfg.par2 && main.is_none() {
        rep.log("Keine par2-Dateien vorhanden – Prüfung übersprungen");
    }
    check_cancel!();

    // 3) Entpacken oder verschieben
    let remaining = top_files(&dir)?;
    let firsts = if cfg.extract { find_first_volumes(&remaining) } else { Vec::new() };
    fs::create_dir_all(&target)?;
    let same_dir = same_path(&dir, &target);
    let mut archive_files: Vec<String> = Vec::new();

    if !firsts.is_empty() {
        rep.stage(PostStage::Extract);
        let t = target.clone();
        let before: HashSet<PathBuf> = blocking(move || list_files_recursive(&t)).await?.into_iter().collect();
        // Vorab: reicht der Platz im Zielordner ungefähr für den Inhalt der Archive?
        let archive_size: u64 = firsts
            .iter()
            .flat_map(|f| volumes_of(f, &remaining))
            .map(|v| fs::metadata(dir.join(v)).map(|m| m.len()).unwrap_or(0))
            .sum();
        if let Some(vol) = volume_info(&target)
            && archive_size > vol.free
        {
            rep.log(&format!(
                "Warnung: Zum Entpacken werden ca. {} gebraucht, frei sind nur {} – das Entpacken kann scheitern.",
                fmt_size(archive_size),
                fmt_size(vol.free)
            ));
        }
        let n = firsts.len();
        for (ai, first) in firsts.iter().enumerate() {
            check_cancel!();
            rep.log(&format!("Entpacke {first} …"));
            let label = if n > 1 { format!("Entpacke {first} ({} von {n})", ai + 1) } else { format!("Entpacke {first}") };
            rep.progress(Some(ai as f64 / n as f64 * 100.0), &label);
            let (rp, lb) = (rep.clone(), label.clone());
            let on_pct: crate::archive::PctFn =
                Arc::new(move |v| rp.progress(Some((ai as f64 + v / 100.0) / n as f64 * 100.0), &lb));
            let a = extract_one(&dir.join(first), &target, job.password.as_deref(), tools, &rep.hooks.log, Some(on_pct), &cancel).await?;
            check_cancel!();
            if !a.ok {
                let msg = if a.wrong_password {
                    "Falsches Passwort".to_string()
                } else if let Some(full) = disk_full_hint(&target, &a.detail) {
                    full
                } else if a.detail.is_empty() {
                    format!("Entpacken fehlgeschlagen: {first}")
                } else {
                    format!("Entpacken fehlgeschlagen: {first} ({})", a.detail)
                };
                result.final_dir = job.dir.clone();
                return finish(false, &msg);
            }
            result.extracted.push(first.clone());
            for v in volumes_of(first, &remaining) {
                if !archive_files.contains(&v) {
                    archive_files.push(v);
                }
            }
        }
        // Ein Durchgang für verschachtelte Archive
        let t = target.clone();
        let after = blocking(move || list_files_recursive(&t)).await?;
        let mut by_dir: Vec<(PathBuf, Vec<String>)> = Vec::new();
        for p in after.into_iter().filter(|p| !before.contains(p)) {
            let (Some(parent), Some(name)) = (p.parent(), p.file_name().and_then(|s| s.to_str())) else { continue };
            match by_dir.iter_mut().find(|(d, _)| d == parent) {
                Some((_, l)) => l.push(name.to_string()),
                None => by_dir.push((parent.to_path_buf(), vec![name.to_string()])),
            }
        }
        let mut nested_done: Vec<PathBuf> = Vec::new();
        for (d, names) in &by_dir {
            for nf in find_first_volumes(names) {
                check_cancel!();
                rep.log(&format!("Entpacke verschachteltes Archiv {nf} …"));
                let a = extract_one(&d.join(&nf), d, job.password.as_deref(), tools, &rep.hooks.log, None, &cancel).await?;
                check_cancel!();
                if !a.ok {
                    let msg = if a.wrong_password {
                        "Falsches Passwort (verschachteltes Archiv)".to_string()
                    } else if a.detail.is_empty() {
                        format!("Entpacken fehlgeschlagen: {nf}")
                    } else {
                        format!("Entpacken fehlgeschlagen: {nf} ({})", a.detail)
                    };
                    return finish(false, &msg);
                }
                for v in volumes_of(&nf, names) {
                    nested_done.push(d.join(v));
                }
                result.extracted.push(nf);
            }
        }
        let (t, log) = (target.clone(), rep.hooks.log.clone());
        let bad = blocking(move || remove_escaping_entries(&t, &*log)).await?;
        if !bad.is_empty() {
            return finish(false, &format!("Entpacken abgebrochen: {} unzulässige(r) Pfad(e) im Archiv entfernt", bad.len()));
        }
        // verschachtelte Archive (Zwischenprodukte) nach Erfolg löschen
        if cfg.delete_archives {
            for p in &nested_done {
                let _ = fs::remove_file(p);
            }
        }
        if cfg.strip_root_folder {
            let (t, log) = (target.clone(), rep.hooks.log.clone());
            if let Err(e) = blocking(move || strip_root(&t, &*log)).await? {
                rep.log(&format!("Wurzelordner nicht entfernt: {e}"));
            }
        }
        // Lose Dateien neben den Archiven (z. B. movie.mkv + subs.7z) wie im Zweig ohne Archive ins Ziel
        // verschieben – sonst gelten sie als Reste und „alles aufräumen“ würde sie löschen.
        if !same_dir {
            let loose: Vec<String> = remaining.iter().filter(|f| !archive_files.contains(f)).cloned().collect();
            if move_loose_files(&dir, &target, &loose, &par2s, &remaining, &repair_backups_before, &cancel).await?.is_none() {
                return Ok(Flow::Cancelled);
            }
        }
        result.final_dir = job.target_dir.clone();
        notes.push(format!("{} Archiv(e) entpackt", result.extracted.len()));
    } else if !same_dir {
        // Keine Archive: Dateien (außer par2) ins Ziel verschieben
        let Some(moved) = move_loose_files(&dir, &target, &remaining, &par2s, &remaining, &repair_backups_before, &cancel).await? else {
            return Ok(Flow::Cancelled);
        };
        result.final_dir = job.target_dir.clone();
        notes.push(format!("{moved} Datei(en) verschoben"));
    } else {
        result.final_dir = job.dir.clone();
    }

    // 4) Aufräumen (nur bei Erfolg)
    rep.stage(PostStage::Cleanup);
    // Unfertige Dateien oder fehlende Artikel ohne par2-Bestätigung: nichts löschen – die Quellen
    // (par2, Archive, .neobinz-part) werden für einen neuen Versuch bzw. eine Reparatur noch gebraucht.
    if job.unfinished_files || (job.missing_articles && !result.par2_verified) {
        rep.log(if job.unfinished_files {
            "Aufräumen übersprungen: nicht alle Dateien konnten fertiggestellt werden – Download-Ordner bleibt erhalten"
        } else {
            "Aufräumen übersprungen: es fehlen Artikel und par2 konnte das Ergebnis nicht bestätigen – Download-Ordner bleibt erhalten"
        });
        if !same_dir && fs::read_dir(&dir).is_ok_and(|mut r| r.next().is_none()) {
            let _ = fs::remove_dir(&dir);
        }
        let msg = if notes.is_empty() { "Fertig".to_string() } else { format!("Fertig: {}", notes.join(", ")) };
        return finish(true, &msg);
    }
    if cfg.delete_archives {
        for f in &archive_files {
            if let Err(e) = fs::remove_file(dir.join(f))
                && e.kind() != io::ErrorKind::NotFound
            {
                rep.log(&format!("Löschen fehlgeschlagen: {f} ({e})"));
            }
        }
    }
    if cfg.delete_par2 {
        for f in &par2s {
            let _ = fs::remove_file(dir.join(f));
        }
    }
    // par2-Reparatur hinterlässt Sicherungen (datei.1) – nach Erfolg entfernen
    if result.repaired && !same_dir {
        for f in top_files(&dir).unwrap_or_default() {
            if RE_BACKUP.is_match(&f) && !repair_backups_before.contains(&f) {
                let _ = fs::remove_file(dir.join(&f));
            }
        }
    }
    if !same_dir && cfg.cleanup_all && !nb_core::util::is_within(&target, &dir) {
        // Option „alles aufräumen“: auch nfo, sfv, par2, Archive und sonstige Reste löschen
        let rest = list_files_recursive(&dir).len();
        let d = dir.clone();
        match blocking(move || fs::remove_dir_all(&d)).await? {
            Err(e) if e.kind() != io::ErrorKind::NotFound => rep.log(&format!("Aufräumen fehlgeschlagen: {e}")),
            _ if rest > 0 => rep.log(&format!("Download-Ordner aufgeräumt: {rest} übrige Datei(en) gelöscht")),
            _ => {}
        }
    } else if !same_dir && fs::read_dir(&dir).is_ok_and(|mut r| r.next().is_none()) {
        // leeren Download-Ordner aufräumen
        let _ = fs::remove_dir(&dir);
    }
    let msg = if notes.is_empty() { "Fertig".to_string() } else { format!("Fertig: {}", notes.join(", ")) };
    finish(true, &msg)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ext_name_wie_node() {
        assert_eq!(ext_name("a.mkv"), ".mkv");
        assert_eq!(ext_name(".bashrc"), "");
        assert_eq!(ext_name("a."), ".");
        assert_eq!(ext_name(".."), "");
        assert_eq!(ext_name("..a"), ".a");
        assert_eq!(ext_name("abc"), "");
    }

    #[test]
    fn fmt_size_mit_komma() {
        assert_eq!(fmt_size(500), "500 B");
        assert_eq!(fmt_size(1536), "1,5 KB");
        assert_eq!(fmt_size(3 * 1024 * 1024 * 1024), "3,0 GB");
    }

    #[test]
    fn unique_name_zaehlt_hoch() {
        let d = tempfile::tempdir().unwrap();
        assert_eq!(unique_name(d.path(), "a.txt"), "a.txt");
        fs::write(d.path().join("a.txt"), "x").unwrap();
        assert_eq!(unique_name(d.path(), "a.txt"), "a (1).txt");
        fs::write(d.path().join("a (1).txt"), "x").unwrap();
        assert_eq!(unique_name(d.path(), "a.txt"), "a (2).txt");
    }

    #[test]
    fn same_path_normalisiert() {
        let d = tempfile::tempdir().unwrap();
        let p = d.path();
        assert!(same_path(p, &p.join("x").join("..")));
        assert!(!same_path(p, &p.join("x")));
    }
}
