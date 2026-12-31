//! Download-Engine: Warteschlange, Verteilung der Artikel auf Server/Verbindungen,
//! Zusammenbau der Dateien, Persistenz und Übergabe an die Nachbearbeitung.
//!
//! Aufbau: Der gesamte Zustand liegt in `State` hinter einem (kurz gehaltenen) Mutex. Synchrone
//! Zustandsänderungen sammeln Folgeaufgaben in `State::fx`; `Engine::with` führt sie nach dem
//! Entsperren aus (Workers wecken, Datei abschließen, Prüfung vorhandener Dateien, …). Ein- und
//! Ausgabe passiert nie unter der Sperre.
use crate::compat::{self, Par2FileEntry, YencPart};
use crate::stats::Stats;
use crate::views::*;
use base64::Engine as _;
use nb_core::config::{data_dir, write_json_atomic};
use nb_core::util::{format_bytes, new_id, now_ms, redact_secrets, sanitize_filename, truncate_utf8, TokenBucket};
use nb_core::{Config, FoundTools, NzbDocument, NzbFile, PostResult, PostStage, ServerConfig};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::sync::{broadcast, Notify};

/// Steht nur in rust/Cargo.toml. Testbauten für den Updater können eine andere Nummer bekommen.
pub const VERSION: &str = match (cfg!(feature = "update-test"), option_env!("NEOBINZ_TEST_VERSION")) {
    (true, Some(v)) => v,
    _ => env!("CARGO_PKG_VERSION"),
};

const PENDING: u8 = 0;
const ACTIVE: u8 = 1;
const DONE: u8 = 2;
const FAILED: u8 = 3;
/// Artikelfehler pro Segment & Server, danach wie „nicht gefunden“
const MAX_SOFT_ERRORS: u8 = 4;
const NO_LEVEL: u32 = u32::MAX;
/// Höchstlänge des Namensteils eines Job-Ordners (vor „.<12 Hex>“) in Byte
const JOB_DIR_NAME_BYTES: usize = 200;
/// Wiederholungen beim Fertigstellen einer Datei (nach 2, 4, 8, 16, 32 s)
const COMPLETE_RETRIES: u32 = 5;

/// Testmodus `NEOBINZ_TEST_FAST=1`: kürzere Wartezeiten (Server-Backoff, Verbindungslimit,
/// Fertigstellen), damit Black-Box-Tests nicht minutenlang warten.
fn test_fast() -> bool {
    static FAST: std::sync::OnceLock<bool> = std::sync::OnceLock::new();
    *FAST.get_or_init(|| std::env::var("NEOBINZ_TEST_FAST").is_ok_and(|v| v == "1"))
}

/// Backoff eines Servers nach Verbindungs-/Anmeldefehlern: 5 s → 10 s → … höchstens 300 s.
fn next_server_backoff(prev: u64) -> u64 {
    let (first, max) = if test_fast() { (1000, 4000) } else { (5000, 300_000) };
    if prev == 0 { first } else { (prev * 2).min(max) }
}

/// Wartezeit vor dem n-ten Versuch (1-basiert), eine Datei fertigzustellen: 2, 4, 8, 16, 32 s.
fn complete_retry_delay(attempt: u32) -> Duration {
    let ms = 1000u64 << attempt.min(10);
    Duration::from_millis(if test_fast() { ms / 10 } else { ms })
}

/// Namensteil des Job-Ordners (vor „.<12 Hex>“), höchstens 200 Byte.
fn job_dir_base(name: &str) -> &str {
    truncate_utf8(name, JOB_DIR_NAME_BYTES)
}

#[derive(Debug, Clone)]
pub struct AppError {
    pub status: u16,
    pub msg: String,
}
impl AppError {
    pub fn new(status: u16, msg: impl Into<String>) -> Self {
        Self { status, msg: msg.into() }
    }
    pub fn bad(msg: impl Into<String>) -> Self {
        Self::new(400, msg)
    }
    pub fn internal(msg: impl Into<String>) -> Self {
        Self::new(500, msg)
    }
}
impl std::fmt::Display for AppError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.msg)
    }
}
impl From<std::io::Error> for AppError {
    fn from(e: std::io::Error) -> Self {
        Self::internal(e.to_string())
    }
}
pub type AResult<T> = Result<T, AppError>;

#[derive(Debug, Clone)]
pub enum Event {
    Log(LogEntry),
    Tick,
    Change,
    Config,
}

struct JobFile {
    index: usize,
    nzb: NzbFile,
    subject_name: Option<String>,
    yenc_name: Option<String>,
    /// aus yEnc
    file_size: Option<u64>,
    status: Vec<u8>,
    /// Bitmaske der Server, die „nicht gefunden“ meldeten
    tried: Vec<u32>,
    soft_errors: Vec<u8>,
    cursor: usize,
    done_bytes: u64,
    failed_bytes: u64,
    total_bytes: u64,
    seg_done: usize,
    seg_failed: usize,
    crc_errors: u32,
    is_par2: bool,
    is_recovery: bool,
    /// Recovery-par2 wird nur bei Bedarf geladen
    held: bool,
    /// nicht benötigt
    skipped: bool,
    finished: bool,
    final_name: Option<String>,
    handle: Option<Arc<std::fs::File>>,
    /// laufende Schreibvorgänge
    writes: usize,
    /// evtl. schon vorhanden: erst nur Segment 0 laden und gegen par2 prüfen
    checking: bool,
    /// vollständige MD5 stimmt mit dem par2-Index überein (übernommene Datei)
    md5ok: bool,
    adopt_busy: bool,
    adopt_again: bool,
    /// fertig geladen, aber noch nicht umbenannt – Nachbearbeitung muss warten
    finalizing: bool,
    /// Fertigstellen (truncate/rename) endgültig gescheitert – Datei gilt trotzdem als abgeschlossen
    complete_error: Option<String>,
    /// fehlgeschlagene Versuche, die Datei fertigzustellen
    complete_tries: u32,
}

impl JobFile {
    fn seg_count(&self) -> usize {
        self.status.len()
    }
}

struct Job {
    id: String,
    name: String,
    password: Option<String>,
    category: Option<String>,
    added: i64,
    started: Option<i64>,
    paused: bool,
    status: JobStatus,
    message: Option<String>,
    dir: PathBuf,
    nzb: NzbDocument,
    files: Vec<JobFile>,
    /// Segmente (Position in files, Segment), die ein Backup-Server versuchen soll
    retry: Vec<(usize, usize)>,
    active: u32,
    deleted: bool,
    recovery_unheld: bool,
    post_retried: bool,
    post_queued: bool,
    bytes_window: u64,
    speed_bps: u64,
    log: VecDeque<String>,
    post_pct: Option<f64>,
    post_detail: Option<String>,
    /// Ordner mit evtl. schon vorhandenen Dateien (früherer/abgebrochener Versuch) – Suchorte
    adopt_dirs: Vec<PathBuf>,
    /// Ordner, aus denen tatsächlich eine Datei per MD5 übernommen wurde (nur diese werden aufgeräumt)
    adopted_dirs: Vec<PathBuf>,
    check_total: usize,
    /// Dateiliste mit MD5 aus der par2-Indexdatei
    par2_entries: Option<Vec<Par2FileEntry>>,
    existing: Option<Vec<(PathBuf, u64)>>,
    space_ignore: bool,
    space_blocked: bool,
    space_note: Option<String>,
    space_checked: bool,
}

struct Task {
    job: String,
    fi: usize,
    s: usize,
    bytes: u64,
    message_id: String,
}

struct ServerRuntime {
    cfg: ServerConfig,
    bit: u32,
    active: u32,
    errors: u32,
    last_error: Option<String>,
    blocked_until: i64,
    /// letzter erfolgreich geladener Artikel / letzte erfolgreiche Anmeldung
    last_ok: i64,
    limit_logged: i64,
    /// angemeldete, offene Verbindungen
    live: u32,
    /// aktueller Backoff nach Verbindungs-/Anmeldefehlern (ms), 0 = keiner
    backoff_ms: u64,
    /// Fehlerserie läuft (Warnung schon protokolliert)
    failing: bool,
    /// aktiviert und vollständig konfiguriert
    usable: bool,
    /// Beginn der laufenden Serie von Verbindungs-/Anmeldefehlern ohne erfolgreiche BODY-Antwort (0 = keine)
    fail_since: i64,
    /// letzte erfolgreiche BODY-Antwort (222 oder 430)
    last_body_ok: i64,
    /// seit 30 min nicht nutzbar: zählt für fehlende Artikel nicht mehr (`level_for`)
    dead: bool,
    /// Ausfall endet hier: danach wird der Server wieder normal versucht
    dead_until: i64,
    /// letzter Verbindungs-/Serverfehler der laufenden Serie
    last_fail_at: i64,
    /// Dauer des letzten Ausfalls (verdoppelt sich bei erneutem Fehler in der Probezeit)
    down_ms: i64,
    /// Ausfall gerade abgelaufen: der nächste Fehler setzt sofort wieder „ausgefallen“
    probe: bool,
    /// Beginn einer Serie von BODY-Ablehnungen (Kontingent, Konto; 0 = keine)
    rejected_since: i64,
    /// Ende der Probezeit nach Ablauf eines Ausfalls
    probe_until: i64,
    /// Beginn von Limit-Meldungen ohne eine einzige offene Verbindung (0 = keine)
    limit_since: i64,
}

/// Ab wann ein Server als dauerhaft nicht nutzbar gilt (30 min; Testmodus 3 s) und wie frisch die
/// erfolgreiche Antwort eines anderen Servers dafür sein muss (5 min; Testmodus 3 s).
fn dead_after_ms() -> i64 {
    if test_fast() { 3000 } else { 30 * 60_000 }
}
fn other_ok_within_ms() -> i64 {
    if test_fast() { 3000 } else { 5 * 60_000 }
}
/// Liegt der letzte Fehler so lange zurück (länger als die größte Sperre), beginnt eine neue Fehlerserie.
fn series_gap_ms() -> i64 {
    if test_fast() { 8000 } else { 10 * 60_000 }
}
/// Lehnt ein Server Abrufe so lange ab (Kontingent, Konto), übernehmen andere Server – ohne 30 min Wartezeit.
fn reject_down_ms() -> i64 {
    if test_fast() { 3000 } else { 2 * 60_000 }
}
/// Ausfall nach erneutem Fehler in der Probezeit: Dauer verdoppelt, höchstens so lange.
const MAX_DOWN_MS: i64 = 4 * 60 * 60_000;
/// Statistik: geladene Bytes höchstens minütlich speichern
const STATS_SAVE_MS: i64 = 60_000;
/// Limit-Meldungen ohne eine einzige offene Verbindung: so lange still abwarten, danach als Serverfehler.
fn limit_grace_ms() -> i64 {
    if test_fast() { 3000 } else { 5 * 60_000 }
}

enum Fx {
    Wake,
    Emit(Event),
    CompleteFile(String, usize),
    TryAdopt(String, usize),
    CleanupAdoptDirs(String),
    RunPostQueue,
    RecheckSpace,
}

struct State {
    cfg: Config,
    jobs: Vec<Job>,
    history: Vec<HistoryView>,
    logs: VecDeque<LogEntry>,
    servers: Vec<ServerRuntime>,
    /// an die Direktsuche verliehene Verbindungen (Server-ID → Anzahl); so viele Arbeiter setzen aus
    lent: HashMap<String, u32>,
    paused: bool,
    pause_reason: Option<String>,
    running: bool,
    epoch: u64,
    tools: FoundTools,
    speed_bps: u64,
    /// Download-Statistik (stats.json); geladene Bytes werden höchstens minütlich gespeichert
    stats: Stats,
    stats_dirty: bool,
    stats_saved_at: i64,
    disk_free: Option<u64>,
    post_queue: VecDeque<String>,
    post_running: bool,
    dirty: bool,
    last_save: i64,
    /// nach einem Speicherfehler: frühester nächster Versuch (ms)
    save_retry_at: i64,
    save_backoff: i64,
    /// Fehlversuche seit dem letzten erfolgreichen Speichern
    save_failures: u32,
    space_pending: bool,
    /// Server-IDs in der Reihenfolge der `tried`-Bits (wird als `serverIds` gespeichert)
    tried_ids: Vec<String>,
    /// überwachter Ordner: schon gemeldete Pfade, die sich nicht umbenennen ließen
    watch_warned: HashSet<PathBuf>,
    watch_pending: Vec<WatchImport>,
    /// Quittungen aus queue.json, deren Auftrag beim Start fehlte (Markierung wird erneut übernommen)
    watch_lost: Vec<WatchImport>,
    /// zählt jede Änderung an `watch_pending`; `watch_saved_rev` ist der Stand im zuletzt gespeicherten queue.json
    watch_rev: u64,
    watch_saved_rev: u64,
    /// offene Quittungen ohne Fortschritt: aktueller Abstand (0 = keiner) und frühester nächster Archivier-Durchgang (ms)
    watch_retry_ms: i64,
    watch_retry_at: i64,
    /// NZB-Namen des letzten Durchgangs: eine neu aufgetauchte Datei setzt den Abstand zurück
    watch_seen: HashSet<String>,
    fx: Vec<Fx>,
}

struct Inner {
    st: Mutex<State>,
    notify: Notify,
    events: broadcast::Sender<Event>,
    bucket: TokenBucket,
    bytes_window: AtomicU64,
    save_lock: tokio::sync::Mutex<()>,
    app_dir: PathBuf,
}

#[derive(Clone)]
pub struct Engine(Arc<Inner>);

fn local_time() -> String {
    chrono::Local::now().format("%H:%M:%S").to_string()
}

/// IDs der Server, wie sie den `tried`-Bits entsprechen (höchstens 32).
fn server_ids(cfg: &Config) -> Vec<String> {
    cfg.servers.iter().take(32).map(|s| s.id.clone()).collect()
}

fn level_for(servers: &[ServerRuntime], tried: u32) -> u32 {
    level_for_with(servers, tried, None)
}

/// Wie `level_for`; `me` zählt auch dann mit, wenn er als nicht nutzbar gilt – so bekommt ein
/// ausgefallener Server weiter Arbeit und kann zeigen, dass er wieder geht.
fn level_for_with(servers: &[ServerRuntime], tried: u32, me: Option<usize>) -> u32 {
    servers
        .iter()
        .enumerate()
        .filter(|(i, s)| s.usable && (!s.dead || me == Some(*i)) && tried & s.bit == 0)
        .map(|(_, s)| s.cfg.priority)
        .min()
        .unwrap_or(NO_LEVEL)
}

/// Gibt es einen aktivierten, nicht ausgefallenen Server?
fn any_alive(servers: &[ServerRuntime]) -> bool {
    servers.iter().any(|s| s.usable && !s.dead)
}

fn rank(f: &JobFile) -> u8 {
    if f.is_par2 && !f.is_recovery {
        0
    } else if f.is_recovery {
        2
    } else {
        1
    }
}

fn is_recovery_name(lower: &str) -> bool {
    // \.vol\d+[+-]\d+\.par2$
    let Some(stem) = lower.strip_suffix(".par2") else { return false };
    let Some(pos) = stem.rfind(".vol") else { return false };
    let rest = &stem[pos + 4..];
    let Some(sep) = rest.find(['+', '-']) else { return false };
    let (a, b) = (&rest[..sep], &rest[sep + 1..]);
    !a.is_empty() && !b.is_empty() && a.bytes().all(|c| c.is_ascii_digit()) && b.bytes().all(|c| c.is_ascii_digit())
}

fn looks_obfuscated(n: &str) -> bool {
    let (stem, ext) = match n.rfind('.') {
        Some(d) => (&n[..d], &n[d + 1..]),
        None => (n, ""),
    };
    let hexy = stem.len() >= 16 && stem.bytes().all(|b| b.is_ascii_hexdigit());
    let good_ext = n.contains('.') && (1..=6).contains(&ext.len()) && ext.bytes().all(|b| b.is_ascii_alphanumeric());
    hexy || !good_ext
}

fn choose_name(f: &JobFile) -> String {
    let fallback = format!("datei{}", f.index);
    let cands: Vec<&String> = [f.subject_name.as_ref(), f.yenc_name.as_ref()].into_iter().flatten().collect();
    let good = cands.iter().find(|n| !looks_obfuscated(n)).or(cands.first());
    sanitize_filename(good.map(|s| s.as_str()).unwrap_or(&fallback), &fallback)
}

fn path_key(p: &Path) -> String {
    let abs = std::path::absolute(p).unwrap_or_else(|_| p.to_path_buf());
    let s = abs.to_string_lossy().trim_end_matches(['/', '\\']).to_string();
    if cfg!(windows) { s.to_lowercase() } else { s }
}

/// Zielnamen, die gerade vergeben, aber noch nicht umbenannt sind. Dateien werden parallel
/// fertiggestellt; ohne Reservierung könnten zwei denselben freien Namen wählen und `rename`
/// würde die erste Datei stillschweigend ersetzen.
static RESERVED_NAMES: std::sync::Mutex<Vec<PathBuf>> = std::sync::Mutex::new(Vec::new());

/// Hält einen Namen reserviert, bis die Datei dort liegt (Drop gibt ihn frei).
pub struct NameReservation(PathBuf);

impl Drop for NameReservation {
    fn drop(&mut self) {
        let mut r = RESERVED_NAMES.lock().unwrap_or_else(|p| p.into_inner());
        if let Some(i) = r.iter().position(|p| *p == self.0) {
            r.swap_remove(i);
        }
    }
}

/// Freier Dateiname in `dir` („a.txt“, sonst „a (1).txt“ …), bis zum Drop der Reservierung exklusiv.
pub fn reserve_unique_name(dir: &Path, name: &str) -> (String, NameReservation) {
    let mut r = RESERVED_NAMES.lock().unwrap_or_else(|p| p.into_inner());
    let free = |n: &str| {
        let p = dir.join(n);
        !p.exists() && !r.iter().any(|q| path_key(q) == path_key(&p))
    };
    let chosen = if free(name) {
        name.to_string()
    } else {
        let (stem, ext) = match name.rfind('.') {
            Some(d) if d > 0 => (&name[..d], &name[d..]),
            _ => (name, ""),
        };
        (1..).map(|i| format!("{stem} ({i}){ext}")).find(|n| free(n)).unwrap()
    };
    let p = dir.join(&chosen);
    r.push(p.clone());
    (chosen, NameReservation(p))
}

pub fn unique_dir(parent: &Path, name: &str) -> PathBuf {
    let mut p = parent.join(name);
    let mut i = 1;
    while p.exists() {
        p = parent.join(format!("{name} ({i})"));
        i += 1;
    }
    p
}

/// Eigenen Job-Ordner entfernen, wenn darin nur noch Teildateien (`.neobinz-part`) liegen – nicht rekursiv.
fn remove_if_empty(dir: &Path) {
    if let Ok(rd) = std::fs::read_dir(dir) {
        let (parts, rest): (Vec<_>, Vec<_>) =
            rd.flatten().partition(|e| e.file_name().to_string_lossy().ends_with(".neobinz-part") && e.file_type().is_ok_and(|t| t.is_file()));
        if rest.is_empty() {
            for e in parts {
                let _ = std::fs::remove_file(e.path());
            }
            let _ = std::fs::remove_dir(dir);
        }
    }
}

fn md5_file(p: &Path) -> std::io::Result<String> {
    use md5::Digest;
    use std::io::Read;
    let mut f = std::fs::File::open(p)?;
    let mut h = md5::Md5::new();
    let mut buf = vec![0u8; 4 * 1024 * 1024];
    loop {
        let n = f.read(&mut buf)?;
        if n == 0 {
            break;
        }
        h.update(&buf[..n]);
    }
    Ok(hex::encode(h.finalize()))
}

fn move_file(from: &Path, to: &Path) -> std::io::Result<()> {
    match std::fs::rename(from, to) {
        Ok(()) => Ok(()),
        Err(_) => {
            // anderes Laufwerk: kopieren und Original löschen
            std::fs::copy(from, to)?;
            std::fs::remove_file(from)
        }
    }
}

fn write_at(f: &std::fs::File, data: &[u8], pos: u64) -> std::io::Result<()> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::FileExt;
        f.write_all_at(data, pos)
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::FileExt;
        let mut done = 0usize;
        while done < data.len() {
            let n = f.seek_write(&data[done..], pos + done as u64)?;
            if n == 0 {
                return Err(std::io::Error::new(std::io::ErrorKind::WriteZero, "Schreiben fehlgeschlagen"));
            }
            done += n;
        }
        Ok(())
    }
}

fn read_head(p: &Path, n: usize) -> std::io::Result<Vec<u8>> {
    use std::io::Read;
    let f = std::fs::File::open(p)?;
    let mut buf = Vec::with_capacity(n);
    f.take(n as u64).read_to_end(&mut buf)?;
    Ok(buf)
}

fn md5_hex(b: &[u8]) -> String {
    use md5::Digest;
    hex::encode(md5::Md5::digest(b))
}

fn drive_root(dir: &str) -> String {
    Path::new(dir)
        .ancestors()
        .last()
        .map(|p| p.to_string_lossy().into_owned())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| dir.to_string())
}

// ======================================================================= State (synchron)
impl State {
    /// Hat der Arbeiter `slot` seine Verbindung gerade verliehen?
    fn benched(&self, si: usize, slot: u32) -> bool {
        self.servers.get(si).is_some_and(|s| self.lent.get(&s.cfg.id).is_some_and(|n| slot >= s.cfg.connections.saturating_sub(*n)))
    }
    fn wake(&mut self) {
        self.fx.push(Fx::Wake);
    }
    fn emit(&mut self, e: Event) {
        self.fx.push(Fx::Emit(e));
    }

    fn log(&mut self, level: &'static str, msg: impl Into<String>, job: Option<&str>) {
        // Schlüssel/Passwörter aus URLs o. Ä. nie ins Protokoll
        let msg = redact_secrets(&msg.into()).into_owned();
        let mut full = msg.clone();
        if let Some(jid) = job
            && let Some(j) = self.jobs.iter_mut().find(|j| j.id == jid) {
                full = format!("[{}] {}", j.name, msg);
                j.log.push_back(format!("{} {}", local_time(), msg));
                while j.log.len() > 300 {
                    j.log.pop_front();
                }
            }
        let e = LogEntry { time: now_ms(), level, msg: full };
        self.logs.push_back(e.clone());
        while self.logs.len() > 500 {
            self.logs.pop_front();
        }
        self.emit(Event::Log(e));
    }

    /// Auftrag verlässt die Warteschlange (fertig, fehlgeschlagen, gelöscht): offene Quittungen merken sich das,
    /// damit ein Neustart die Markierung nur archiviert und nicht erneut übernimmt.
    fn mark_receipt_done(&mut self, jid: &str) {
        let mut changed = false;
        for r in self.watch_pending.iter_mut().filter(|r| r.job_id.as_deref() == Some(jid) && !r.job_done) {
            r.job_done = true;
            changed = true;
        }
        if changed {
            self.watch_rev += 1;
            self.dirty = true;
        }
    }

    fn job_mut(&mut self, id: &str) -> Option<&mut Job> {
        self.jobs.iter_mut().find(|j| j.id == id)
    }
    fn job(&self, id: &str) -> Option<&Job> {
        self.jobs.iter().find(|j| j.id == id)
    }
    fn get_job(&mut self, id: &str) -> AResult<&mut Job> {
        self.job_mut(id).ok_or_else(|| AppError::new(404, "Job nicht gefunden"))
    }

    // ------------------------------------------------------------ Verteilung
    fn pick_task(&mut self, si: usize) -> Option<Task> {
        let primary = level_for_with(&self.servers, 0, Some(si));
        let (bit, prio) = (self.servers[si].bit, self.servers[si].cfg.priority);
        let servers = &self.servers;
        let mut chosen: Option<(usize, usize, usize)> = None; // (job, file, seg)
        'jobs: for (ji, job) in self.jobs.iter_mut().enumerate() {
            if job.paused
                || job.space_blocked
                || !job.space_checked
                || job.deleted
                || matches!(job.status, JobStatus::Done | JobStatus::Failed)
                || job.status.is_post()
            {
                continue;
            }
            // 1. Retry-Liste (Segmente, die ein anderer Server nicht hatte)
            let mut i = 0;
            while i < job.retry.len() {
                let (fi, s) = job.retry[i];
                let tried = job.files[fi].tried[s];
                if tried & bit != 0 || level_for_with(servers, tried, Some(si)) != prio {
                    i += 1;
                    continue;
                }
                job.retry.remove(i);
                if job.files[fi].status[s] != PENDING {
                    continue;
                }
                chosen = Some((ji, fi, s));
                break 'jobs;
            }
            // 2. Neue Segmente – nur Server der höchsten Priorität
            if prio != primary {
                continue;
            }
            for (fi, f) in job.files.iter_mut().enumerate() {
                if f.finished || f.held || f.skipped {
                    continue;
                }
                if f.checking {
                    if f.status[0] == PENDING && f.tried[0] == 0 {
                        chosen = Some((ji, fi, 0));
                        break 'jobs;
                    }
                    continue;
                }
                let mut s = f.cursor;
                while s < f.status.len() {
                    if f.status[s] == PENDING && f.tried[s] == 0 {
                        if s == f.cursor {
                            f.cursor = s + 1;
                        }
                        chosen = Some((ji, fi, s));
                        break 'jobs;
                    }
                    if s == f.cursor && f.status[s] != PENDING {
                        f.cursor = s + 1;
                    }
                    s += 1;
                }
            }
        }
        let (ji, fi, s) = chosen?;
        Some(self.claim(ji, fi, s))
    }

    fn claim(&mut self, ji: usize, fi: usize, s: usize) -> Task {
        let job = &mut self.jobs[ji];
        let f = &mut job.files[fi];
        f.status[s] = ACTIVE;
        if job.started.is_none() {
            job.started = Some(now_ms());
        }
        if job.status == JobStatus::Queued {
            job.status = JobStatus::Downloading;
        }
        let seg = &f.nzb.segments[s];
        Task { job: job.id.clone(), fi, s, bytes: seg.bytes, message_id: seg.message_id.clone() }
    }

    fn release_segment(&mut self, t: &Task) {
        let Some(tried) = self.job(&t.job).and_then(|j| j.files.get(t.fi)).filter(|f| f.status[t.s] == ACTIVE).map(|f| f.tried[t.s])
        else {
            return;
        };
        // Kein Server mehr zuständig (z. B. Backup inzwischen deaktiviert): abschließen statt ewig warten
        // (ohne Eintrag in der Retry-Liste – der bliebe sonst bis zum Ende des Jobs liegen)
        let give_up = tried != 0 && level_for(&self.servers, tried) == NO_LEVEL && any_alive(&self.servers);
        let Some(job) = self.job_mut(&t.job) else { return };
        let f = &mut job.files[t.fi];
        f.status[t.s] = PENDING;
        if tried == 0 {
            f.cursor = f.cursor.min(t.s);
        } else if !give_up {
            job.retry.push((t.fi, t.s));
        }
        if give_up {
            self.finish_segment(t, FAILED, false);
        }
        self.wake();
    }

    /// Jedes PENDING-Segment, für das kein Server mehr zuständig ist, wird als FAILED abgeschlossen
    /// (sonst hinge der Job für immer). Ohne aktivierten Server wartet der Job stattdessen.
    fn fail_unreachable_segments(&mut self) {
        if !any_alive(&self.servers) {
            return;
        }
        let mut todo = vec![];
        for job in self.jobs.iter().filter(|j| !j.deleted) {
            for (fi, f) in job.files.iter().enumerate().filter(|(_, f)| !f.finished) {
                for s in 0..f.status.len() {
                    if f.status[s] == PENDING && f.tried[s] != 0 && level_for(&self.servers, f.tried[s]) == NO_LEVEL {
                        todo.push((job.id.clone(), fi, s));
                    }
                }
            }
        }
        for (job, fi, s) in todo {
            self.finish_segment(&Task { job, fi, s, bytes: 0, message_id: String::new() }, FAILED, false);
        }
    }

    /// `tried`-Bits unfertiger Dateien löschen (die Serverliste hat sich geändert, die Bits passen nicht mehr).
    fn reset_tried(job: &mut Job) {
        for f in job.files.iter_mut().filter(|f| !f.finished) {
            f.tried.fill(0);
            f.soft_errors.fill(0);
            f.cursor = 0;
        }
        job.retry.clear();
    }

    /// Erste erfolgreiche Antwort nach einer Fehlerserie: Backoff zurücksetzen, „wieder erreichbar“.
    fn server_ok(&mut self, si: usize, epoch: u64) {
        let Some(s) = self.srv(si, epoch) else { return };
        s.backoff_ms = 0;
        s.last_body_ok = now_ms();
        s.fail_since = 0;
        s.rejected_since = 0;
        s.probe = false;
        s.down_ms = 0;
        s.dead = false; // wieder nutzbar, ohne Meldung
        if s.failing {
            s.failing = false;
            let name = s.cfg.name.clone();
            self.log("info", format!("Server {name}: wieder erreichbar"), None);
        }
    }

    /// Verbindungs-/Anmeldefehler: Server für den Backoff sperren (Segment wird ohne Zählung zurückgelegt).
    fn server_failed(&mut self, si: usize, epoch: u64, msg: &str, rejected: bool) {
        let Some(s) = self.srv(si, epoch) else { return };
        s.errors += 1;
        s.last_error = Some(msg.to_string());
        let now = now_ms();
        // Einzelne Fehler mit langer Pause dazwischen (z. B. ein Backup-Server, der nur selten gebraucht
        // wird) sind keine durchgehende Fehlerserie: neu beginnen statt den alten Beginn weiterzuführen.
        if s.fail_since != 0 && now - s.last_fail_at > series_gap_ms() {
            s.fail_since = 0;
            s.rejected_since = 0;
            s.backoff_ms = 0;
            s.failing = false;
        }
        if s.fail_since == 0 {
            s.fail_since = now;
        }
        if rejected && s.rejected_since == 0 {
            s.rejected_since = now;
        }
        s.last_fail_at = now;
        if now < s.blocked_until {
            return; // gleiche Runde: eine andere Verbindung hat den Server schon gesperrt
        }
        s.backoff_ms = next_server_backoff(s.backoff_ms);
        s.blocked_until = now + s.backoff_ms as i64;
        if !s.failing {
            s.failing = true;
            let (name, secs) = (s.cfg.name.clone(), s.backoff_ms.div_ceil(1000));
            self.log("warn", format!("Server {name}: {msg} – neuer Versuch in {secs} s"), None);
        }
    }

    /// Server, die seit 30 min nur Verbindungs-/Anmeldefehler liefern, während ein anderer Server in den
    /// letzten 5 min erfolgreich geantwortet hat, gelten als ausgefallen: fehlende Artikel werden dann
    /// nicht mehr für sie aufgehoben. Fallen alle aus, ist das ein Ausfall – dann wird nur gewartet.
    fn check_dead_servers(&mut self) {
        let now = now_ms();
        self.expire_dead(now);
        // Serien ohne neuen Fehler seit `series_gap_ms` sind beendet (der Server wurde nur nicht mehr gebraucht):
        // sonst gälte ein Backup-Server nach einem einzelnen alten Fehler 30 min später als ausgefallen.
        for s in self.servers.iter_mut() {
            if s.probe && now >= s.probe_until {
                s.probe = false; // Probezeit vorbei
            }
            if s.fail_since != 0 && now - s.last_fail_at > series_gap_ms() {
                s.fail_since = 0;
                s.rejected_since = 0;
                s.backoff_ms = 0;
                s.failing = false;
            }
        }
        let mut newly = vec![];
        let mut special: Vec<(usize, i64, String)> = vec![];
        for i in 0..self.servers.len() {
            let s = &self.servers[i];
            if !s.usable || s.dead || s.fail_since == 0 {
                continue;
            }
            let others = self.servers.iter().enumerate().any(|(j, o)| j != i && o.usable && !o.dead);
            let since = s.fail_since;
            // Ein anderer Server antwortet (in den letzten 5 min bzw. seit kurz vor Beginn der Fehlerserie)
            // und steckt selbst nicht in einer Fehlerserie – sonst ist es eher ein Ausfall der eigenen Leitung.
            // Ohne die zweite Bedingung hinge der Job, sobald der andere Server alles andere geladen hat.
            let other_ok = self.servers.iter().enumerate().any(|(j, o)| {
                j != i
                    && o.usable
                    && !o.dead
                    && o.fail_since == 0
                    && o.last_body_ok > 0
                    && (now - o.last_body_ok <= other_ok_within_ms() || o.last_body_ok >= since - other_ok_within_ms())
            });
            if s.probe && other_ok {
                // erneuter Fehler direkt nach Ablauf des Ausfalls: gleich wieder überspringen, doppelt so lange
                let ms = (s.down_ms.max(dead_after_ms()) * 2).min(MAX_DOWN_MS);
                let name = s.cfg.name.clone();
                special.push((i, ms, format!("Server {name}: weiterhin nicht nutzbar – wird für fehlende Artikel übersprungen")));
                continue;
            }
            if others && s.rejected_since != 0 && now - s.rejected_since >= reject_down_ms() {
                // Server antwortet, lehnt aber ab (Kontingent aufgebraucht, Konto abgelaufen): andere Server übernehmen
                let name = s.cfg.name.clone();
                special.push((i, dead_after_ms(), format!("Server {name}: lehnt Abrufe ab – andere Server übernehmen")));
                continue;
            }
            if now - s.fail_since < dead_after_ms() {
                continue;
            }
            if other_ok {
                newly.push(i);
            }
        }
        if newly.is_empty() && special.is_empty() {
            return;
        }
        for i in newly {
            let name = self.servers[i].cfg.name.clone();
            special.push((i, dead_after_ms(), format!("Server {name}: seit 30 min nicht nutzbar – wird für fehlende Artikel übersprungen")));
        }
        for (i, ms, msg) in special {
            let s = &mut self.servers[i];
            s.dead = true;
            s.probe = false;
            s.down_ms = ms;
            s.dead_until = now + ms;
            self.log("warn", msg, None);
        }
        self.fail_unreachable_segments();
        self.wake();
    }

    /// Ausfall nach Ablauf aufheben: der Server wird wieder für neue und fehlende Artikel versucht,
    /// mit frischer Fehlerserie. Sonst bliebe er bis zum Neustart übersprungen.
    fn expire_dead(&mut self, now: i64) {
        let mut any = false;
        for i in 0..self.servers.len() {
            let s = &mut self.servers[i];
            if !s.dead || now < s.dead_until {
                continue;
            }
            s.dead = false;
            s.probe = true;
            s.probe_until = now + series_gap_ms();
            s.fail_since = 0;
            s.rejected_since = 0;
            s.backoff_ms = 0;
            s.blocked_until = 0;
            s.failing = false;
            let name = s.cfg.name.clone();
            self.log("info", format!("Server {name}: wird wieder versucht"), None);
            any = true;
        }
        if any {
            self.wake();
        }
    }

    /// Plattenfehler beim Schreiben eines Teils: alle Downloads pausieren (einmal protokolliert).
    fn disk_error(&mut self, msg: &str) {
        if self.paused {
            return;
        }
        self.paused = true;
        self.pause_reason = Some("Schreibfehler".into());
        self.log("error", format!("Schreibfehler: {msg} – Downloads pausiert"), None);
        self.dirty = true;
        self.wake();
        self.emit(Event::Change);
    }

    /// Laufzeitdaten des Servers `si` – nur solange die Worker-Generation `epoch` aktuell ist
    /// (nach einer Serveränderung zeigt ein alter Index sonst auf einen anderen oder keinen Server).
    fn srv(&mut self, si: usize, epoch: u64) -> Option<&mut ServerRuntime> {
        if self.epoch != epoch {
            return None;
        }
        self.servers.get_mut(si)
    }

    fn mark_not_found(&mut self, t: &Task, si: usize, epoch: u64) {
        let Some(bit) = self.srv(si, epoch).map(|s| s.bit) else {
            self.release_segment(t);
            return;
        };
        let Some(ji) = self.jobs.iter().position(|j| j.id == t.job) else { return };
        let tried = {
            let f = &mut self.jobs[ji].files[t.fi];
            f.tried[t.s] |= bit;
            f.tried[t.s]
        };
        if level_for(&self.servers, tried) == NO_LEVEL {
            self.finish_segment(t, FAILED, false);
        } else {
            let job = &mut self.jobs[ji];
            job.files[t.fi].status[t.s] = PENDING;
            job.retry.push((t.fi, t.s));
            self.wake();
        }
    }

    fn requeue_failed_for_new_servers(&mut self) {
        let servers = &self.servers;
        for job in self.jobs.iter_mut() {
            // neu aufbauen statt anhängen: sonst wächst die Retry-Liste mit jeder Serveränderung um Duplikate
            job.retry.clear();
            for (fi, f) in job.files.iter().enumerate() {
                if f.finished {
                    continue;
                }
                for s in 0..f.status.len() {
                    if f.status[s] == PENDING && f.tried[s] != 0 && level_for(servers, f.tried[s]) != NO_LEVEL {
                        job.retry.push((fi, s));
                    }
                }
            }
        }
    }

    fn finish_segment(&mut self, t: &Task, result: u8, crc_error: bool) {
        let Some(job) = self.job_mut(&t.job) else { return };
        let jid = job.id.clone();
        let f = &mut job.files[t.fi];
        if f.status[t.s] == DONE || f.status[t.s] == FAILED {
            return;
        }
        f.status[t.s] = result;
        let b = f.nzb.segments[t.s].bytes;
        if result == DONE {
            f.done_bytes += b;
            f.seg_done += 1;
        } else {
            f.failed_bytes += b;
            f.seg_failed += 1;
        }
        if crc_error {
            f.crc_errors += 1;
        }
        let complete = f.seg_done + f.seg_failed == f.seg_count();
        let checking0 = f.checking && t.s == 0;
        self.dirty = true;
        if checking0 {
            // Datei besteht nur aus diesem Artikel: ist damit ohnehin komplett
            if complete {
                self.end_check(&jid, t.fi);
            } else {
                self.fx.push(Fx::TryAdopt(jid.clone(), t.fi));
            }
        }
        if complete {
            self.fx.push(Fx::CompleteFile(jid, t.fi));
        }
    }

    fn check_job_progress(&mut self, jid: &str) {
        let post_par2 = self.cfg.post.par2;
        let Some(job) = self.job_mut(jid) else { return };
        // fertig = abgeschlossen und umbenannt (oder ohne Artikel, oder endgültig gescheitert)
        if !job
            .files
            .iter()
            .filter(|f| !f.held && !f.skipped)
            .all(|f| f.finished && !f.finalizing && (f.final_name.is_some() || f.seg_done == 0 || f.complete_error.is_some()))
        {
            return;
        }
        let held = job.files.iter().filter(|f| f.held).count();
        let damaged = job.files.iter().any(|f| f.seg_failed > 0 || f.crc_errors > 0);
        if held > 0 && damaged && post_par2 {
            self.unhold_recovery(jid, "Artikel fehlen – lade Reparaturdaten (par2)");
            return;
        }
        for f in job.files.iter_mut().filter(|f| f.held) {
            f.held = false;
            f.skipped = true;
        }
        if held > 0 {
            self.log("info", format!("Reparaturdaten nicht nötig – {held} par2-Dateien übersprungen"), Some(jid));
        }
        self.enqueue_post(jid);
    }

    fn unhold_recovery(&mut self, jid: &str, reason: &str) {
        let Some(job) = self.job_mut(jid) else { return };
        let mut n = 0;
        for f in job.files.iter_mut().filter(|f| (f.held || f.skipped) && !f.finished) {
            f.held = false;
            f.skipped = false;
            f.cursor = 0;
            n += 1;
        }
        if n == 0 {
            return;
        }
        job.recovery_unheld = true;
        job.status = JobStatus::Queued;
        self.log("info", format!("{reason} ({n} Dateien)"), Some(jid));
        self.dirty = true;
        self.wake();
    }

    fn enqueue_post(&mut self, jid: &str) {
        // nur einmal: übernommene Dateien und par2-Index können fast gleichzeitig „fertig“ melden
        let Some(job) = self.job_mut(jid) else { return };
        if job.post_queued || job.deleted {
            return;
        }
        job.post_queued = true;
        job.status = JobStatus::Postprocessing;
        job.message = Some("Wartet auf Nachbearbeitung".into());
        self.post_queue.push_back(jid.to_string());
        self.fx.push(Fx::RunPostQueue);
    }

    fn check_message(job: &mut Job) {
        let open = job.files.iter().filter(|x| x.checking).count();
        let total = job.check_total.max(open);
        job.message = Some(if total > 1 {
            format!("Prüfe vorhandene Dateien … {} von {}", total - open, total)
        } else {
            "Prüfe vorhandene Dateien …".into()
        });
    }

    fn end_check(&mut self, jid: &str, fi: usize) {
        let Some(job) = self.job_mut(jid) else { return };
        if !job.files[fi].checking {
            return;
        }
        job.files[fi].checking = false;
        let checking_msg = job.message.as_deref().is_some_and(|m| m.starts_with("Prüfe vorhandene Dateien …"));
        if checking_msg {
            State::check_message(job);
        }
        if !job.files.iter().any(|x| x.checking) {
            if checking_msg {
                job.message = None;
            }
            self.fx.push(Fx::CleanupAdoptDirs(jid.to_string()));
        }
        self.dirty = true;
        self.wake();
        self.emit(Event::Change);
    }

    fn index_pending(job: &Job) -> bool {
        let mut index = job.files.iter().filter(|f| f.is_par2 && !f.is_recovery).peekable();
        index.peek().is_some() && !index.all(|f| f.finished)
    }

    fn add_entries(job: &mut Job, entries: Vec<Par2FileEntry>) {
        let list = job.par2_entries.get_or_insert_with(Vec::new);
        let mut seen: HashSet<String> = list.iter().map(|e| e.file_id.clone()).collect();
        for e in entries {
            if seen.insert(e.file_id.clone()) {
                list.push(e);
            }
        }
    }

    fn set_paused(&mut self, p: bool, reason: Option<String>) {
        self.paused = p;
        self.pause_reason = if p { reason.clone() } else { None };
        let msg = if p {
            match &reason {
                Some(r) => format!("Downloads pausiert: {r}"),
                None => "Downloads pausiert".into(),
            }
        } else {
            "Downloads fortgesetzt".into()
        };
        self.log("info", msg, None);
        self.dirty = true; // die globale Pause gehört in queue.json
        self.wake();
        self.emit(Event::Change);
    }

    #[allow(clippy::too_many_arguments)]
    fn build_job(&self, jid: String, name: String, doc: NzbDocument, password: Option<String>, category: Option<String>, added: i64, paused: bool) -> Job {
        let mut files: Vec<JobFile> = doc
            .files
            .iter()
            .enumerate()
            .map(|(index, nf)| {
                let n = nf.segments.len();
                let subject_name = compat::filename_from_subject(&nf.subject);
                let lower = subject_name.as_deref().unwrap_or("").to_lowercase();
                let is_par2 = lower.ends_with(".par2");
                let is_recovery = is_par2 && is_recovery_name(&lower);
                JobFile {
                    index,
                    nzb: nf.clone(),
                    subject_name,
                    yenc_name: None,
                    file_size: None,
                    status: vec![PENDING; n],
                    tried: vec![0; n],
                    soft_errors: vec![0; n],
                    cursor: 0,
                    done_bytes: 0,
                    failed_bytes: 0,
                    total_bytes: nf.segments.iter().map(|s| s.bytes).sum(),
                    seg_done: 0,
                    seg_failed: 0,
                    crc_errors: 0,
                    is_par2,
                    is_recovery,
                    held: false,
                    skipped: false,
                    finished: false,
                    final_name: None,
                    handle: None,
                    writes: 0,
                    checking: false,
                    md5ok: false,
                    adopt_busy: false,
                    adopt_again: false,
                    finalizing: false,
                    complete_error: None,
                    complete_tries: 0,
                }
            })
            .collect();
        // Reihenfolge: par2-Index zuerst (für Deobfuskierung), dann Daten, Recovery-par2 nur bei Bedarf
        files.sort_by(|a, b| rank(a).cmp(&rank(b)).then(a.index.cmp(&b.index)));
        let has_index = files.iter().any(|f| f.is_par2 && !f.is_recovery);
        let mut smallest: Option<usize> = None;
        for (i, f) in files.iter_mut().enumerate() {
            if f.is_recovery {
                f.held = true;
                smallest = match smallest {
                    None => Some(i),
                    Some(s) => Some(s), // wird unten genau bestimmt
                };
            }
        }
        if !has_index {
            // keine Index-par2 → kleinste Recovery-Datei sofort laden
            if let Some(si) = files
                .iter()
                .enumerate()
                .filter(|(_, f)| f.is_recovery)
                .min_by_key(|(_, f)| f.total_bytes)
                .map(|(i, _)| i)
            {
                files[si].held = false;
            }
        }
        let _ = smallest;
        Job {
            dir: PathBuf::from(&self.cfg.download_dir).join(format!("{}.{jid}", job_dir_base(&name))),
            id: jid,
            name,
            password,
            category,
            added,
            started: None,
            paused,
            status: JobStatus::Queued,
            message: None,
            nzb: doc,
            files,
            retry: vec![],
            active: 0,
            deleted: false,
            recovery_unheld: false,
            post_retried: false,
            post_queued: false,
            bytes_window: 0,
            speed_bps: 0,
            log: VecDeque::new(),
            post_pct: None,
            post_detail: None,
            adopt_dirs: vec![],
            adopted_dirs: vec![],
            check_total: 0,
            par2_entries: None,
            existing: None,
            space_ignore: false,
            space_blocked: false,
            space_note: None,
            space_checked: false,
        }
    }

    fn job_view(&self, j: &Job) -> JobView {
        let (mut total, mut done, mut failed) = (0u64, 0u64, 0u64);
        let files: Vec<FileView> = j
            .files
            .iter()
            .filter(|f| !f.skipped)
            .map(|f| {
                total += f.total_bytes;
                done += f.done_bytes;
                failed += f.failed_bytes;
                FileView {
                    name: f
                        .final_name
                        .clone()
                        .or_else(|| f.subject_name.clone())
                        .or_else(|| f.yenc_name.clone())
                        .unwrap_or_else(|| format!("Datei {}", f.index + 1)),
                    total_bytes: f.total_bytes,
                    done_bytes: f.done_bytes,
                    segments_total: f.seg_count(),
                    segments_done: f.seg_done,
                    segments_failed: f.seg_failed,
                    is_par2: f.is_par2,
                }
            })
            .collect();
        let held: u64 = j.files.iter().filter(|f| f.held).map(|f| f.total_bytes).sum();
        let eff_total = total.saturating_sub(held).max(1);
        let left = eff_total.saturating_sub(done + failed);
        let mut status = j.status;
        if j.paused && !status.is_post() {
            status = JobStatus::Paused;
        }
        let post = j.status.is_post();
        JobView {
            id: j.id.clone(),
            name: j.name.clone(),
            status,
            total_bytes: eff_total,
            done_bytes: done,
            failed_bytes: failed,
            progress: ((done + failed) as f64 / eff_total as f64).min(1.0),
            speed_bps: j.speed_bps,
            eta_sec: if j.speed_bps > 0 { Some((left as f64 / j.speed_bps as f64).round() as u64) } else { None },
            password: j.password.clone(),
            category: j.category.clone(),
            added: j.added,
            message: j.message.clone(),
            post_progress: if post { j.post_pct } else { None },
            post_detail: if post { j.post_detail.clone() } else { None },
            space_note: j.space_note.clone(),
            space_blocked: j.space_blocked,
            files,
        }
    }

    fn state_view(&self) -> StateView {
        let queue: Vec<JobView> = self.jobs.iter().map(|j| self.job_view(j)).collect();
        let left: u64 = queue
            .iter()
            .filter(|j| !j.status.is_post())
            .map(|j| j.total_bytes.saturating_sub(j.done_bytes + j.failed_bytes))
            .sum();
        StateView {
            version: VERSION,
            paused: self.paused,
            speed_bps: self.speed_bps,
            speed_limit_bps: self.cfg.speed_limit_bps,
            queue_bytes_left: left,
            eta_sec: if self.speed_bps > 0 { Some((left as f64 / self.speed_bps as f64).round() as u64) } else { None },
            disk_free_bytes: self.disk_free,
            queue,
            history: self.history.clone(),
            servers: self
                .servers
                .iter()
                .map(|s| ServerView {
                    id: s.cfg.id.clone(),
                    name: s.cfg.name.clone(),
                    enabled: s.cfg.enabled,
                    active_connections: s.active,
                    errors: s.errors,
                    last_error: s.last_error.clone(),
                })
                .collect(),
            tools: self.tools.clone(),
        }
    }

    fn snapshot_queue(&self) -> QueueFile {
        let b64 = base64::engine::general_purpose::STANDARD;
        let jobs: Vec<Value> = self
            .jobs
            .iter()
            .map(|j| {
                let files: Vec<Value> = j
                    .files
                    .iter()
                    .map(|f| {
                        let st: Vec<u8> = f.status.iter().map(|&x| if x == ACTIVE { PENDING } else { x }).collect();
                        let tr: Vec<u8> = f.tried.iter().flat_map(|t| t.to_le_bytes()).collect();
                        let mut o = json!({
                            "index": f.index, "yencName": f.yenc_name, "fileSize": f.file_size, "held": f.held,
                            "skipped": f.skipped, "finished": f.finished, "finalName": f.final_name,
                            "crcErrors": f.crc_errors, "status": b64.encode(st), "tried": b64.encode(tr),
                        });
                        if f.md5ok {
                            o["md5ok"] = json!(true);
                        }
                        if let Some(e) = &f.complete_error {
                            o["completeError"] = json!(e);
                        }
                        o
                    })
                    .collect();
                json!({
                    "id": j.id, "name": j.name, "password": j.password, "category": j.category, "added": j.added,
                    "started": j.started, "paused": j.paused, "dir": j.dir.to_string_lossy(),
                    "recoveryUnheld": j.recovery_unheld, "postRetried": j.post_retried, "spaceIgnore": j.space_ignore,
                    "files": files,
                })
            })
            .collect();
        QueueFile { version: 1, paused: self.paused, server_ids: self.tried_ids.clone(), jobs, watch_pending: self.watch_pending.clone() }
    }
}

/// Inhalt von queue.json. Als Struktur (nicht als `Value`) geschrieben, damit die Feldreihenfolge wie in Node
/// bleibt, z. B. Quittungen `path, size, mtime, jobId[, jobDone]`.
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct QueueFile {
    version: u32,
    paused: bool,
    server_ids: Vec<String>,
    jobs: Vec<Value>,
    watch_pending: Vec<WatchImport>,
}

// ======================================================================= Engine (asynchron)
/// Ausgeliehene Verbindungen (siehe `Engine::lend_connections`).
pub struct Lease {
    engine: Engine,
    server_id: String,
    pub count: u32,
}

impl Drop for Lease {
    fn drop(&mut self) {
        self.engine.with(|st| {
            st.lent.remove(&self.server_id);
            st.wake();
        });
    }
}

impl Engine {
    pub fn new(cfg: Config, app_dir: PathBuf) -> Self {
        let (events, _) = broadcast::channel(1024);
        let bucket = TokenBucket::new(cfg.speed_limit_bps);
        Engine(Arc::new(Inner {
            st: Mutex::new(State {
                tried_ids: server_ids(&cfg),
                cfg,
                jobs: vec![],
                history: vec![],
                logs: VecDeque::new(),
                servers: vec![],
                lent: HashMap::new(),
                paused: false,
                pause_reason: None,
                running: false,
                epoch: 0,
                tools: FoundTools::default(),
                speed_bps: 0,
                stats: Stats::empty(now_ms().max(0) as u64),
                stats_dirty: false,
                stats_saved_at: 0,
                disk_free: None,
                post_queue: VecDeque::new(),
                post_running: false,
                dirty: false,
                last_save: 0,
                save_retry_at: 0,
                save_backoff: 0,
                save_failures: 0,
                space_pending: false,
                watch_warned: HashSet::new(),
                watch_pending: Vec::new(),
                watch_lost: Vec::new(),
                watch_rev: 0,
                watch_saved_rev: 0,
                watch_retry_ms: 0,
                watch_retry_at: 0,
                watch_seen: HashSet::new(),
                fx: vec![],
            }),
            notify: Notify::new(),
            events,
            bucket,
            bytes_window: AtomicU64::new(0),
            save_lock: tokio::sync::Mutex::new(()),
            app_dir,
        }))
    }

    pub fn subscribe(&self) -> broadcast::Receiver<Event> {
        self.0.events.subscribe()
    }

    /// Zustand ändern; Folgeaufgaben laufen nach dem Entsperren.
    fn with<R>(&self, f: impl FnOnce(&mut State) -> R) -> R {
        let (r, fx) = {
            let mut st = self.0.st.lock().unwrap();
            let r = f(&mut st);
            (r, std::mem::take(&mut st.fx))
        };
        self.dispatch(fx);
        r
    }

    fn dispatch(&self, fx: Vec<Fx>) {
        for e in fx {
            match e {
                Fx::Wake => self.0.notify.notify_waiters(),
                Fx::Emit(ev) => {
                    let _ = self.0.events.send(ev);
                }
                Fx::CompleteFile(j, fi) => {
                    let me = self.clone();
                    tokio::spawn(async move {
                        if let Err(e) = me.complete_file(&j, fi).await {
                            me.log_job("error", format!("Datei abschließen: {e}"), &j);
                        }
                    });
                }
                Fx::TryAdopt(j, fi) => {
                    let me = self.clone();
                    tokio::spawn(async move {
                        if let Err(e) = me.try_adopt(&j, fi).await {
                            me.log_job("warn", format!("Prüfung vorhandener Datei: {e}"), &j);
                            me.with(|st| st.end_check(&j, fi));
                        }
                    });
                }
                Fx::CleanupAdoptDirs(j) => {
                    let me = self.clone();
                    tokio::spawn(async move { me.cleanup_adopt_dirs(&j).await });
                }
                Fx::RunPostQueue => {
                    let me = self.clone();
                    tokio::spawn(async move { me.run_post_queue().await });
                }
                Fx::RecheckSpace => self.recheck_space(),
            }
        }
    }

    pub fn log(&self, level: &'static str, msg: impl Into<String>) {
        self.with(|st| st.log(level, msg, None));
    }
    fn log_job(&self, level: &'static str, msg: impl Into<String>, jid: &str) {
        self.with(|st| st.log(level, msg, Some(jid)));
    }

    pub fn config(&self) -> Config {
        self.0.st.lock().unwrap().cfg.clone()
    }
    pub fn state(&self) -> StateView {
        self.0.st.lock().unwrap().state_view()
    }
    pub fn logs(&self) -> Vec<LogEntry> {
        self.0.st.lock().unwrap().logs.iter().cloned().collect()
    }

    async fn wait_for_work(&self, ms: u64) {
        let _ = tokio::time::timeout(Duration::from_millis(ms), self.0.notify.notified()).await;
    }

    // ------------------------------------------------------------ Start/Stop
    pub async fn start(&self) -> AResult<()> {
        let cfg = self.with(|st| {
            st.running = true;
            st.cfg.clone()
        });
        std::fs::create_dir_all(&cfg.download_dir)?;
        std::fs::create_dir_all(&cfg.complete_dir)?;
        std::fs::create_dir_all(data_dir().join("nzb"))?;
        // Reste abgebrochener Speichervorgänge (queue.json.<pid>.<seq>.tmp …)
        nb_core::config::cleanup_tmp_files(&data_dir());
        nb_core::config::cleanup_tmp_files(&data_dir().join("nzb"));
        let tools = compat::find_tools(&cfg.tools, &self.0.app_dir).await;
        self.with(|st| st.tools = tools.clone());
        self.load_state().await;
        self.recover_watch_dir().await;
        self.start_workers();
        let me = self.clone();
        tokio::spawn(async move {
            let mut t = tokio::time::interval(Duration::from_secs(1));
            let mut n: u64 = 0;
            loop {
                t.tick().await;
                if !me.0.st.lock().unwrap().running {
                    break;
                }
                me.tick().await;
                n += 1;
                if n.is_multiple_of(5) {
                    me.scan_watch_dir().await;
                }
                if n.is_multiple_of(10) {
                    me.check_disk().await;
                }
            }
        });
        self.check_disk().await;
        let threads = std::thread::available_parallelism().map(|n| n.get()).unwrap_or(1);
        let ok = |o: &Option<String>| if o.is_some() { "ok" } else { "fehlt" };
        self.log(
            "info",
            format!(
                "NeoBinz {VERSION} gestartet – par2: {}, 7-Zip: {}, unrar: {}, Decoder-Threads: {threads}",
                ok(&tools.par2),
                ok(&tools.seven_zip),
                ok(&tools.unrar)
            ),
        );
        let ids: Vec<String> = self.with(|st| st.jobs.iter().map(|j| j.id.clone()).collect());
        for id in ids {
            self.with(|st| st.check_job_progress(&id));
        }
        Ok(())
    }

    pub async fn stop(&self) {
        self.with(|st| {
            st.running = false;
            st.epoch += 1;
            st.wake();
            // noch nicht gezählte Bytes des laufenden Takts in die Statistik
            let n = self.0.bytes_window.swap(0, Ordering::Relaxed);
            if n > 0 {
                st.stats.add_bytes(n, now_ms().max(0) as u64);
                st.stats_dirty = true;
            }
        });
        self.save_now().await;
        self.with(|st| {
            for j in st.jobs.iter_mut() {
                for f in j.files.iter_mut() {
                    f.handle = None;
                }
            }
        });
    }

    pub async fn apply_config(&self, cfg: Config) {
        let changed = self.with(|st| {
            let changed = cfg.servers != st.cfg.servers;
            st.cfg = cfg.clone();
            changed
        });
        self.0.bucket.set_rate(cfg.speed_limit_bps);
        let _ = std::fs::create_dir_all(&cfg.download_dir);
        let _ = std::fs::create_dir_all(&cfg.complete_dir);
        let tools = compat::find_tools(&cfg.tools, &self.0.app_dir).await;
        self.with(|st| {
            st.tools = tools;
            st.wake();
        });
        if changed {
            self.start_workers();
        }
        self.recheck_space();
    }

    pub async fn rescan_tools(&self) -> FoundTools {
        let cfg = self.config();
        let tools = compat::find_tools(&cfg.tools, &self.0.app_dir).await;
        self.with(|st| st.tools = tools.clone());
        tools
    }

    // ------------------------------------------------------------ Worker
    fn start_workers(&self) {
        let (epoch, plan) = self.with(|st| {
            st.epoch += 1;
            let old = std::mem::take(&mut st.servers);
            st.servers = st
                .cfg
                .servers
                .iter()
                .take(32)
                .enumerate()
                .map(|(i, cfg)| ServerRuntime {
                    bit: 1u32 << i,
                    active: 0,
                    errors: 0,
                    last_error: if cfg.enabled && !cfg.username.is_empty() && cfg.password.is_empty() {
                        Some("Passwort fehlt – bitte unter Einstellungen → Server eintragen".into())
                    } else {
                        None
                    },
                    blocked_until: 0,
                    last_ok: 0,
                    limit_logged: 0,
                    live: 0,
                    backoff_ms: 0,
                    failing: false,
                    fail_since: 0,
                    last_body_ok: 0,
                    dead: false,
                    dead_until: 0,
                    last_fail_at: 0,
                    down_ms: 0,
                    probe: false,
                    rejected_since: 0,
                    probe_until: 0,
                    limit_since: 0,
                    usable: cfg.enabled && !(!cfg.username.is_empty() && cfg.password.is_empty()),
                    cfg: cfg.clone(),
                })
                .collect();
            // Zustand desselben Servers (gleiche ID, gleicher Zugang) übernehmen: sonst vergisst eine Serveränderung,
            // dass ein Server ausgefallen ist bzw. ein anderer eben noch lieferte – und ein Job hinge für immer.
            for s in st.servers.iter_mut().filter(|s| s.usable) {
                let Some(p) = old.iter().find(|o| o.cfg.id == s.cfg.id && o.cfg.host == s.cfg.host && o.cfg.port == s.cfg.port)
                else {
                    continue;
                };
                s.last_ok = p.last_ok;
                s.last_body_ok = p.last_body_ok;
                // Fehler- und Sperrzustand nur bei gleichem Zugang (sonst bliebe z. B. ein korrigiertes Passwort gesperrt)
                let (c, o) = (&s.cfg, &p.cfg);
                if c.username != o.username || c.password != o.password || c.ssl != o.ssl || c.reject_unauthorized != o.reject_unauthorized {
                    continue;
                }
                s.errors = p.errors;
                s.last_error = p.last_error.clone();
                s.blocked_until = p.blocked_until;
                s.limit_logged = p.limit_logged;
                s.backoff_ms = p.backoff_ms;
                s.failing = p.failing;
                s.fail_since = p.fail_since;
                s.dead = p.dead;
                s.dead_until = p.dead_until;
                s.last_fail_at = p.last_fail_at;
                s.down_ms = p.down_ms;
                s.probe = p.probe;
                s.rejected_since = p.rejected_since;
                s.probe_until = p.probe_until;
                s.limit_since = p.limit_since;
            }
            // Andere Serverliste (gelöscht, umsortiert …): die tried-Bits passen nicht mehr
            let ids = server_ids(&st.cfg);
            if ids != st.tried_ids {
                for j in st.jobs.iter_mut() {
                    State::reset_tried(j);
                }
                st.tried_ids = ids;
                st.dirty = true;
            }
            // Nach Serveränderung dürfen „nicht gefunden“-Segmente neu versucht werden
            st.requeue_failed_for_new_servers();
            // … und Segmente, für die kein Server mehr zuständig ist, werden abgeschlossen
            st.fail_unreachable_segments();
            st.wake();
            let plan: Vec<(usize, u32)> =
                st.servers.iter().enumerate().filter(|(_, s)| s.usable).map(|(i, s)| (i, s.cfg.connections)).collect();
            (st.epoch, plan)
        });
        for (si, conns) in plan {
            for c in 0..conns {
                let me = self.clone();
                tokio::spawn(async move {
                    // gestaffelt verbinden, um den Server nicht zu fluten
                    tokio::time::sleep(Duration::from_millis(c as u64 * 50)).await;
                    me.run_worker(si, epoch, c).await;
                });
            }
        }
    }

    fn alive(&self, epoch: u64) -> bool {
        let st = self.0.st.lock().unwrap();
        st.running && st.epoch == epoch
    }

    async fn run_worker(&self, si: usize, epoch: u64, slot: u32) {
        let mut conn: Option<compat::Conn> = None;
        let mut idle_since = now_ms();
        let mut rng_state = (si as u64 + 1).wrapping_mul(0x9E37_79B9_7F4A_7C15) ^ now_ms() as u64;
        let mut rand_ms = move |max: u64| {
            rng_state ^= rng_state << 13;
            rng_state ^= rng_state >> 7;
            rng_state ^= rng_state << 17;
            rng_state % max.max(1)
        };
        while self.alive(epoch) {
            let has_conn = conn.as_ref().is_some_and(|c| c.connected());
            // Verbindung an die Direktsuche verliehen: abmelden und warten
            if self.with(|st| st.epoch == epoch && st.benched(si, slot)) {
                if let Some(c) = conn.take() {
                    self.with(|st| {
                        if let Some(s) = st.srv(si, epoch) {
                            s.live = s.live.saturating_sub(1)
                        }
                    });
                    c.quit().await;
                }
                self.wait_for_work(1000).await;
                continue;
            }
            let (blocked, task, srv_cfg) = self.with(|st| {
                if st.epoch != epoch || si >= st.servers.len() {
                    return (true, None, None);
                }
                // gesperrter Server: keine neuen Verbindungen; wer schon verbunden ist, lädt weiter
                if !has_conn && now_ms() < st.servers[si].blocked_until {
                    return (true, None, None);
                }
                let task = if st.paused { None } else { st.pick_task(si) };
                if let Some(t) = &task {
                    st.servers[si].active += 1;
                    if let Some(j) = st.job_mut(&t.job) {
                        j.active += 1;
                    }
                }
                (false, task, Some(st.servers[si].cfg.clone()))
            });
            if blocked {
                self.wait_for_work(1000).await;
                continue;
            }
            let Some(task) = task else {
                if conn.is_some() && now_ms() - idle_since > 60_000
                    && let Some(c) = conn.take() {
                        self.with(|st| {
                            if let Some(s) = st.srv(si, epoch) {
                                s.live = s.live.saturating_sub(1)
                            }
                        });
                        tokio::spawn(async move { c.quit().await });
                    }
                self.wait_for_work(1000).await;
                continue;
            };
            let srv = srv_cfg.unwrap();
            idle_since = now_ms();
            let outcome = self.process_task(&mut conn, si, epoch, &srv, &task).await;
            // Zähler zurücksetzen (finally)
            self.with(|st| {
                if let Some(s) = st.srv(si, epoch) {
                    s.active = s.active.saturating_sub(1);
                }
                if let Some(j) = st.job_mut(&task.job) {
                    j.active = j.active.saturating_sub(1);
                }
            });
            match outcome {
                Ok(()) => self.with(|st| st.server_ok(si, epoch)),
                Err(WorkErr::NotFound) => {
                    self.with(|st| {
                        st.server_ok(si, epoch); // der Server antwortet
                        st.mark_not_found(&task, si, epoch)
                    });
                }
                Err(WorkErr::BadId { msg }) => {
                    self.with(|st| {
                        st.mark_not_found(&task, si, epoch);
                        if let Some(s) = st.srv(si, epoch) {
                            s.last_error = Some(msg.clone());
                        }
                    });
                }
                Err(WorkErr::Disk { msg }) => {
                    // Plattenfehler: weder Artikel noch Server bestrafen, Verbindung bleibt; alles pausieren
                    self.with(|st| {
                        st.release_segment(&task);
                        st.disk_error(&msg);
                    });
                }
                Err(WorkErr::Article { msg }) => {
                    // Fehler des Artikels (Abbruch im Rumpf, unerwartete BODY-Antwort): zählt gegen das Segment
                    if conn.as_ref().is_some_and(|c| !c.connected()) {
                        conn = None;
                        self.with(|st| {
                            if let Some(s) = st.srv(si, epoch) {
                                s.live = s.live.saturating_sub(1);
                            }
                        });
                    }
                    self.with(|st| {
                        let mut give_up = false;
                        if let Some(j) = st.job_mut(&task.job) {
                            let se = &mut j.files[task.fi].soft_errors[task.s];
                            *se += 1;
                            if *se >= MAX_SOFT_ERRORS {
                                *se = 0;
                                give_up = true;
                            }
                        }
                        if give_up {
                            st.mark_not_found(&task, si, epoch);
                        } else {
                            st.release_segment(&task);
                        }
                        if let Some(s) = st.srv(si, epoch) {
                            s.errors += 1;
                            s.last_error = Some(msg.clone());
                        }
                    });
                }
                Err(WorkErr::Conn { msg, code, limit, rejected }) => {
                    let had_conn = conn.take().is_some();
                    let auth_fail = matches!(code, Some(481 | 482 | 502));
                    let jitter = if test_fast() { 1000 + rand_ms(1000) } else { 20_000 + rand_ms(20_000) };
                    // Verbindungslimit: der Server meldet es so, oder andere Verbindungen laden gerade
                    // erfolgreich (dann können die Zugangsdaten nicht falsch sein).
                    let (is_limit, log_limit) = self.with(|st| {
                        // Verbindungs-/Serverfehler zählen nie gegen den Artikel
                        st.release_segment(&task);
                        let Some(s) = st.srv(si, epoch) else { return (false, false) };
                        if had_conn {
                            s.live = s.live.saturating_sub(1);
                        }
                        // Ablehnung auf BODY (Kontingent, Konto) nach erfolgreicher Anmeldung ist kein Verbindungslimit
                        // Ein Limit gibt es nur, wenn der Server gerade Verbindungen zulässt: ohne eine einzige offene
                        // Verbindung (z. B. dauerhaft „400 service discontinued“) wäre es sonst eine Endlosschleife ohne Hinweis.
                        // Ohne offene Verbindung gilt ein Limit nur 5 min lang (z. B. nach einem Neustart zählt der
                        // Anbieter alte Sitzungen noch), danach als Serverfehler.
                        let hint = limit || (auth_fail && !rejected);
                        if hint && s.live == 0 && s.limit_since == 0 {
                            s.limit_since = now_ms();
                        }
                        let is_limit = hint && (s.live > 0 || now_ms() - s.limit_since < limit_grace_ms());
                        let mut log_limit = false;
                        if is_limit {
                            // sperrt nur neue Verbindungen – bestehende laden weiter
                            s.blocked_until = s.blocked_until.max(now_ms() + jitter as i64);
                            if now_ms() - s.limit_logged > 5 * 60_000 {
                                s.limit_logged = now_ms();
                                log_limit = true;
                            }
                        } else {
                            st.server_failed(si, epoch, &msg, rejected && !limit);
                        }
                        (is_limit, log_limit)
                    });
                    if is_limit {
                        if log_limit {
                            let (name, n) = (srv.name.clone(), srv.connections);
                            self.log("warn", format!("Server {name}: Anbieter lässt gerade nicht alle {n} Verbindungen zu ({msg}) – überzählige Verbindungen versuchen es später erneut"));
                        }
                        tokio::time::sleep(Duration::from_millis(jitter)).await;
                    }
                    // sonst: Server ist über blocked_until gesperrt, die Schleife wartet
                }
            }
        }
        if let Some(c) = conn.take() {
            self.with(|st| {
                if let Some(s) = st.srv(si, epoch) {
                    s.live = s.live.saturating_sub(1)
                }
            });
            c.quit().await;
        }
    }

    /// Abbruch nach BODY, aber vor der Statuszeile: Hat derselbe Server in den letzten 60 s erfolgreich
    /// geantwortet (222/430), liegt es am Artikel (Soft-Error) – sonst bleibt es ein Verbindungsfehler.
    /// So erzeugt ein Server, der bei einem bestimmten Artikel trennt, keine Endlosschleife.
    fn body_abort_kind(&self, si: usize, epoch: u64, e: WorkErr) -> WorkErr {
        match e {
            WorkErr::Conn { msg, code: None, limit: false, rejected: false } => {
                let recent = self.with(|st| st.srv(si, epoch).is_some_and(|s| s.last_body_ok > 0 && now_ms() - s.last_body_ok <= 60_000));
                if recent { WorkErr::Article { msg } } else { WorkErr::Conn { msg, code: None, limit: false, rejected: false } }
            }
            other => other,
        }
    }

    async fn connect_conn(&self, conn: &mut Option<compat::Conn>, si: usize, epoch: u64, srv: &ServerConfig) -> Result<(), WorkErr> {
        // eine (vom Server getrennte) alte Verbindung zählt nicht mehr als offen
        if conn.take().is_some() {
            self.with(|st| {
                if let Some(s) = st.srv(si, epoch) {
                    s.live = s.live.saturating_sub(1);
                }
            });
        }
        let c = compat::Conn::connect(srv, 60_000).await?;
        *conn = Some(c);
        self.with(|st| {
            if let Some(s) = st.srv(si, epoch) {
                s.last_ok = now_ms(); // Anmeldung klappt – Zugangsdaten sind richtig
                s.live += 1;
                s.limit_since = 0;
                // während einer Fehlerserie (z. B. BODY 502 nach erfolgreicher Anmeldung) bleibt der Hinweis stehen
                if s.fail_since == 0 {
                    s.last_error = None;
                }
            }
        });
        Ok(())
    }

    async fn process_task(&self, conn: &mut Option<compat::Conn>, si: usize, epoch: u64, srv: &ServerConfig, task: &Task) -> Result<(), WorkErr> {
        let mut fresh = false;
        if conn.as_ref().is_none_or(|c| !c.connected()) {
            self.connect_conn(conn, si, epoch, srv).await?;
            fresh = true;
        }
        self.0.bucket.take(task.bytes).await;
        let first = match conn.as_ref() {
            Some(c) => c.body(&task.message_id).await,
            None => Err(WorkErr::Conn { msg: "Nicht mit dem Server verbunden".into(), code: None, limit: false, rejected: false }),
        };
        let body = match first {
            // Eine länger offene Verbindung kann der Server inzwischen geschlossen haben: einmal neu verbinden
            Err(WorkErr::Conn { code: None, .. }) if !fresh => {
                self.connect_conn(conn, si, epoch, srv).await?;
                match conn.as_ref() {
                    Some(c) => c.body(&task.message_id).await.map_err(|e| self.body_abort_kind(si, epoch, e))?,
                    None => return Err(WorkErr::Conn { msg: "Nicht mit dem Server verbunden".into(), code: None, limit: false, rejected: false }),
                }
            }
            other => other.map_err(|e| self.body_abort_kind(si, epoch, e))?,
        };
        let n = body.len() as u64;
        self.0.bytes_window.fetch_add(n, Ordering::Relaxed);
        self.with(|st| {
            if let Some(j) = st.job_mut(&task.job) {
                j.bytes_window += n;
            }
        });
        let part = tokio::task::spawn_blocking(move || compat::decode_yenc(&body))
            .await
            .map_err(|_| WorkErr::NotFound)?
            .map_err(|_| WorkErr::NotFound)?; // Dekodierfehler: wie „nicht gefunden“
        let crc_bad = part.crc_ok == Some(false);
        if crc_bad {
            // CRC-Fehler bzw. fehlendes =yend: lieber auf einem anderen zuständigen Server versuchen
            let retried = self.with(|st| {
                let Some(bit) = st.srv(si, epoch).map(|s| s.bit) else {
                    // alte Worker-Generation (Serverliste geändert): Segment ohne Zählung zurücklegen
                    st.release_segment(task);
                    return true;
                };
                let Some(ji) = st.jobs.iter().position(|j| j.id == task.job) else { return false };
                let tried = st.jobs[ji].files[task.fi].tried[task.s] | bit;
                if level_for(&st.servers, tried) == NO_LEVEL {
                    return false;
                }
                let job = &mut st.jobs[ji];
                let f = &mut job.files[task.fi];
                if f.status[task.s] != ACTIVE {
                    return true;
                }
                f.tried[task.s] = tried;
                f.status[task.s] = PENDING;
                job.retry.push((task.fi, task.s));
                st.wake();
                true
            });
            if retried {
                return Ok(());
            }
        }
        self.write_part(task, part).await?;
        self.with(|st| {
            st.finish_segment(task, DONE, crc_bad);
            if let Some(s) = st.srv(si, epoch) {
                s.last_ok = now_ms();
                s.last_error = None; // Server funktioniert wieder
            }
        });
        Ok(())
    }

    fn part_path(dir: &Path, index: usize) -> PathBuf {
        dir.join(format!("{index:04}.neobinz-part"))
    }

    async fn open_file(&self, jid: &str, fi: usize) -> AResult<Arc<std::fs::File>> {
        let (existing, dir, index) = self.with(|st| {
            let j = st.job(jid).filter(|j| !j.deleted).ok_or_else(|| AppError::new(404, "Job nicht gefunden"))?;
            let f = &j.files[fi];
            Ok::<_, AppError>((f.handle.clone(), j.dir.clone(), f.index))
        })?;
        if let Some(h) = existing {
            return Ok(h);
        }
        let h = tokio::task::spawn_blocking(move || -> std::io::Result<std::fs::File> {
            std::fs::create_dir_all(&dir)?;
            std::fs::OpenOptions::new().read(true).write(true).create(true).truncate(false).open(Self::part_path(&dir, index))
        })
        .await
        .map_err(|e| AppError::internal(e.to_string()))??;
        let h = Arc::new(h);
        Ok(self.with(|st| match st.job_mut(jid) {
            Some(j) => j.files[fi].handle.get_or_insert(h).clone(),
            None => h,
        }))
    }

    async fn write_part(&self, t: &Task, part: YencPart) -> Result<(), WorkErr> {
        let pos = {
            let mut skip = false;
            let mut out_of_range = false;
            let pos = self.with(|st| {
                let Some(job) = st.job_mut(&t.job) else {
                    skip = true;
                    return 0;
                };
                let deleted = job.deleted;
                let f = &mut job.files[t.fi];
                if deleted || (f.finished && f.final_name.is_some()) {
                    skip = true;
                    return 0;
                }
                if !part.name.is_empty() && f.yenc_name.is_none() {
                    f.yenc_name = Some(part.name.clone());
                }
                if part.file_size > 0 && f.file_size.is_none() {
                    f.file_size = Some(part.file_size);
                }
                let mut pos = part.begin.max(1) - 1;
                if part.begin == 0 && part.part.unwrap_or(0) > 1 {
                    // ohne =ypart: Position aus Segmentgrößen schätzen
                    pos = (part.part.unwrap_or(1) as u64 - 1) * part.data.len() as u64;
                }
                if let Some(fs) = f.file_size
                    && pos + part.data.len() as u64 > fs {
                        out_of_range = true;
                        return pos;
                    }
                // im selben Lock wie die deleted-Prüfung: delete_job wartet auf laufende Schreibvorgänge
                f.writes += 1;
                pos
            });
            if skip {
                return Ok(());
            }
            if out_of_range {
                return Err(WorkErr::NotFound); // „Teil liegt außerhalb der Dateigröße“ – wie Dekodierfehler
            }
            pos
        };
        let res = match self.open_file(&t.job, t.fi).await {
            Ok(h) => tokio::task::spawn_blocking(move || write_at(&h, &part.data, pos)).await,
            Err(err) => Ok(Err(std::io::Error::other(err.msg))),
        };
        let gone = self.with(|st| st.job(&t.job).is_none_or(|j| j.deleted));
        self.with(|st| {
            if let Some(j) = st.job_mut(&t.job) {
                let f = &mut j.files[t.fi];
                f.writes = f.writes.saturating_sub(1);
            }
        });
        match res {
            Ok(Ok(())) => Ok(()),
            _ if gone => Ok(()), // Job wurde inzwischen gelöscht – kein Serverfehler
            Ok(Err(e)) => Err(WorkErr::Disk { msg: e.to_string() }),
            Err(e) => Err(WorkErr::Disk { msg: e.to_string() }),
        }
    }

    async fn wait_writes(&self, jid: &str, fi: usize) {
        loop {
            let busy = self.with(|st| st.job(jid).map(|j| j.files[fi].writes > 0).unwrap_or(false));
            if !busy {
                return;
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    }

    fn complete_file_boxed<'a>(&'a self, jid: &'a str, fi: usize) -> std::pin::Pin<Box<dyn std::future::Future<Output = AResult<()>> + Send + 'a>> {
        Box::pin(self.complete_file(jid, fi))
    }

    async fn complete_file(&self, jid: &str, fi: usize) -> AResult<()> {
        let go = self.with(|st| {
            let Some(j) = st.job_mut(jid) else { return false };
            let f = &mut j.files[fi];
            if f.finished {
                return false;
            }
            f.finished = true;
            f.finalizing = true;
            true
        });
        if !go {
            return Ok(());
        }
        self.wait_writes(jid, fi).await;
        let info = self.with(|st| {
            let j = st.job_mut(jid)?;
            let deleted = j.deleted;
            let dir = j.dir.clone();
            let f = &mut j.files[fi];
            let h = f.handle.take();
            Some((deleted, dir, f.index, f.seg_done, f.file_size, h, choose_name(f), f.subject_name.clone()))
        });
        let Some((deleted, dir, index, seg_done, file_size, handle, name, subject)) = info else { return Ok(()) };
        if deleted {
            return Ok(());
        }
        let part = Self::part_path(&dir, index);
        if seg_done == 0 {
            drop(handle);
            let _ = std::fs::remove_file(&part);
            self.log_job("warn", format!("{}: keine Artikel verfügbar", subject.unwrap_or_else(|| "Datei".into())), jid);
        } else {
            let (dir2, part2, name2) = (dir.clone(), part.clone(), name.clone());
            let renamed = tokio::task::spawn_blocking(move || -> std::io::Result<String> {
                if let Some(sz) = file_size {
                    match &handle {
                        Some(h) => h.set_len(sz)?,
                        None => std::fs::OpenOptions::new().write(true).open(&part2)?.set_len(sz)?,
                    }
                }
                drop(handle);
                let (n, _reserved) = reserve_unique_name(&dir2, &name2);
                std::fs::rename(&part2, dir2.join(&n))?;
                Ok(n)
            })
            .await
            .unwrap_or_else(|e| Err(std::io::Error::other(e.to_string())));
            let final_name = match renamed {
                Ok(n) => n,
                Err(e) => {
                    // truncate/rename gescheitert (Rechte, Virenscanner, zu langer Name …): später erneut versuchen
                    let err = e.to_string();
                    let (tries, give_up) = self.with(|st| {
                        let Some(j) = st.job_mut(jid) else { return (0, false) };
                        let f = &mut j.files[fi];
                        f.finalizing = false;
                        f.finished = false;
                        f.complete_tries += 1;
                        let give_up = f.complete_tries > COMPLETE_RETRIES;
                        if give_up {
                            f.complete_error = Some(err.clone());
                            f.finished = true;
                        }
                        let tries = f.complete_tries;
                        st.dirty = true;
                        (tries, give_up)
                    });
                    if tries == 0 {
                        return Ok(()); // Job inzwischen weg
                    }
                    if !give_up {
                        if tries == 1 {
                            let secs = complete_retry_delay(1).as_secs().max(1);
                            self.log_job("warn", format!("{name}: konnte nicht fertiggestellt werden: {err} – neuer Versuch in {secs} s"), jid);
                        }
                        let me = self.clone();
                        let j = jid.to_string();
                        let epoch = self.with(|st| st.epoch);
                        tokio::spawn(async move {
                            tokio::time::sleep(complete_retry_delay(tries)).await;
                            // Engine inzwischen gestoppt (bzw. neu gestartet): nichts mehr tun
                            if !me.alive(epoch) {
                                return;
                            }
                            if let Err(e) = me.complete_file_boxed(&j, fi).await {
                                me.log_job("error", format!("Datei abschließen: {e}"), &j);
                            }
                        });
                        return Ok(());
                    }
                    self.log_job("error", format!("{name}: konnte nicht fertiggestellt werden: {err}"), jid);
                    self.with(|st| st.check_job_progress(jid));
                    return Ok(());
                }
            };
            let warn = self.with(|st| {
                let j = st.job_mut(jid)?;
                let f = &mut j.files[fi];
                f.final_name = Some(final_name.clone());
                f.complete_tries = 0;
                (f.seg_failed > 0).then(|| format!("{final_name}: {} von {} Artikeln fehlen", f.seg_failed, f.seg_count()))
            });
            if let Some(w) = warn {
                self.log_job("warn", w, jid);
            }
        }
        let is_index = self.with(|st| {
            st.dirty = true;
            let Some(j) = st.job_mut(jid) else { return false };
            j.files[fi].finalizing = false;
            j.files[fi].is_par2 && !j.files[fi].is_recovery
        });
        if is_index {
            self.on_index_done(jid).await;
        }
        self.with(|st| st.check_job_progress(jid));
        Ok(())
    }

    // ------------------------------------------------------------ Nachbearbeitung
    async fn run_post_queue(&self) {
        let go = self.with(|st| {
            if st.post_running {
                return false;
            }
            st.post_running = true;
            true
        });
        if !go {
            return;
        }
        loop {
            let next = self.with(|st| st.post_queue.pop_front());
            let Some(jid) = next else { break };
            let deleted = self.with(|st| st.job(&jid).map(|j| j.deleted).unwrap_or(true));
            if deleted {
                continue;
            }
            self.post_process(&jid).await;
        }
        self.with(|st| st.post_running = false);
        // falls während des Abschlusses noch etwas eingereiht wurde
        let more = self.with(|st| !st.post_queue.is_empty());
        if more {
            Box::pin(self.run_post_queue()).await;
        }
    }

    async fn post_process(&self, jid: &str) {
        let prep = self.with(|st| {
            let complete = st.cfg.complete_dir.clone();
            let post = st.cfg.post.clone();
            let tools = st.tools.clone();
            let j = st.job_mut(jid)?;
            j.message = None;
            let verified: Vec<String> = j.files.iter().filter(|f| f.md5ok).filter_map(|f| f.final_name.clone()).collect();
            let unfinished = j.files.iter().any(|f| f.complete_error.is_some());
            let missing = j.files.iter().any(|f| f.seg_failed > 0 || f.crc_errors > 0);
            Some((complete, post, tools, j.name.clone(), j.dir.clone(), j.password.clone(), verified, unfinished, missing))
        });
        let Some((complete, post, tools, name, dir, password, verified, unfinished, missing)) = prep else { return };
        let target = unique_dir(Path::new(&complete), &sanitize_filename(&name, "download"));
        let _ = std::fs::create_dir_all(&dir);
        let pj = nb_core::PostJob {
            id: jid.to_string(),
            name: name.clone(),
            dir: dir.to_string_lossy().into_owned(),
            target_dir: target.to_string_lossy().into_owned(),
            password,
            verified_files: verified,
            unfinished_files: unfinished,
            missing_articles: missing,
        };
        let me = self.clone();
        let j1 = jid.to_string();
        let log_fn: compat::LogFn = Arc::new(move |m: String| me.log_job("info", m, &j1));
        let me = self.clone();
        let j2 = jid.to_string();
        let stage_fn: compat::StageFn = Arc::new(move |s: PostStage| {
            me.with(|st| {
                if let Some(j) = st.job_mut(&j2) {
                    j.status = match s {
                        PostStage::Verify => JobStatus::Verifying,
                        PostStage::Repair => JobStatus::Repairing,
                        PostStage::Extract => JobStatus::Extracting,
                        _ => JobStatus::Postprocessing,
                    };
                    j.post_pct = None;
                    j.post_detail = None;
                }
            })
        });
        let me = self.clone();
        let j3 = jid.to_string();
        let progress_fn: compat::ProgressFn = Arc::new(move |p: Option<f64>, d: Option<String>| {
            me.with(|st| {
                if let Some(j) = st.job_mut(&j3) {
                    j.post_pct = p.map(|x| (x * 10.0).round() / 10.0);
                    if let Some(d) = d {
                        j.post_detail = Some(d);
                    }
                }
            })
        });
        let result: PostResult = compat::run_post_process(pj, &post, &tools, log_fn, stage_fn, progress_fn).await.unwrap_or_else(|e| PostResult {
            ok: false,
            message: format!("Nachbearbeitung abgebrochen: {e}"),
            final_dir: dir.to_string_lossy().into_owned(),
            ..Default::default()
        });
        enum Next {
            Retry,
            Done { ok: bool, adopt: Vec<PathBuf>, dir: PathBuf, delete_par2: bool, cleanup_all: bool, final_dir: String },
            Gone,
        }
        let next = self.with(|st| {
            let delete_par2 = st.cfg.post.delete_par2;
            let cleanup_all = st.cfg.post.cleanup_all;
            let final_dir = result.final_dir.clone();
            let Some(j) = st.job_mut(jid) else { return Next::Gone };
            if j.deleted {
                return Next::Gone;
            }
            // Reparatur fehlgeschlagen, aber übersprungene Reparaturdaten vorhanden → nachladen und erneut versuchen
            if !result.ok && !j.post_retried && j.files.iter().any(|f| f.skipped) {
                j.post_retried = true;
                j.post_queued = false;
                st.unhold_recovery(jid, &format!("{} – lade Reparaturdaten nach", result.message));
                return Next::Retry;
            }
            let failed_segs: usize = j.files.iter().map(|f| f.seg_failed).sum();
            let crc_errors: usize = j.files.iter().map(|f| f.crc_errors as usize).sum();
            let size: u64 = j.files.iter().filter(|f| !f.skipped).map(|f| f.total_bytes).sum();
            let started = j.started.unwrap_or(j.added);
            let mut ok = result.ok;
            let mut message = result.message.clone();
            if failed_segs > 0 && result.ok && result.repaired {
                message.push_str(&format!(" ({failed_segs} fehlende Artikel repariert)"));
            }
            // Fehlende/fehlerhafte Artikel ohne erfolgreiche par2-Prüfung: nicht als „Fertig“ melden
            let damaged = failed_segs + crc_errors;
            if damaged > 0 && result.ok && !result.par2_verified {
                ok = false;
                message = format!("{message} – unvollständig: {damaged} Artikel fehlen bzw. fehlerhaft, keine par2-Prüfung möglich");
            }
            // Dateien, die sich nicht fertigstellen ließen
            let hints: Vec<String> = j
                .files
                .iter()
                .filter_map(|f| f.complete_error.as_ref().map(|e| format!("{}: konnte nicht fertiggestellt werden: {e}", choose_name(f))))
                .collect();
            if !hints.is_empty() {
                ok = false;
                message = format!("{message} – {}", hints.join("; "));
            }
            let entry = HistoryView {
                id: j.id.clone(),
                name: j.name.clone(),
                status: if ok { "done".into() } else { "failed".into() },
                size_bytes: size,
                completed_at: now_ms(),
                duration_sec: ((now_ms() - started) as f64 / 1000.0).round() as i64,
                path: result.final_dir.clone(),
                message: message.clone(),
                log: j.log.iter().rev().take(100).rev().cloned().collect(),
            };
            let adopt = j.adopted_dirs.clone();
            let dir = j.dir.clone();
            st.log(
                if ok { "info" } else { "error" },
                format!("{}: {}", if ok { "Fertig" } else { "Fehlgeschlagen" }, if ok { &result.message } else { &message }),
                Some(jid),
            );
            st.history.insert(0, entry);
            st.history.truncate(500);
            st.stats.add_job(ok, now_ms().max(0) as u64);
            st.stats_dirty = true;
            st.jobs.retain(|x| x.id != jid);
            st.mark_receipt_done(jid);
            st.dirty = true;
            Next::Done { ok, adopt, dir, delete_par2, cleanup_all, final_dir }
        });
        if let Next::Done { ok, adopt, dir, delete_par2, cleanup_all, final_dir } = next {
            if ok {
                if cleanup_all {
                    self.cleanup_earlier_attempts(jid, &adopt, &dir, &final_dir).await;
                } else if delete_par2 {
                    self.cleanup_adopt_leftovers(jid, &adopt, &dir).await;
                }
                remove_if_empty(&dir);
                let _ = std::fs::remove_file(data_dir().join("nzb").join(format!("{jid}.nzb")));
            }
            self.save_now().await;
            self.with(|st| st.emit(Event::Change));
        }
    }

    /// Leiht Verbindungen eines Servers für die Direktsuche aus: alle, wenn dort gerade nichts geladen wird, sonst die
    /// Hälfte (höchstens `max`). Wartet kurz, bis die Downloads sie freigegeben haben. Zurück gehen sie beim Drop.
    pub async fn lend_connections(&self, server_id: &str, max: u32) -> Lease {
        let count = self.with(|st| {
            let Some(s) = st.servers.iter().find(|s| s.cfg.id == server_id) else { return 1 };
            let all = s.cfg.connections;
            let n = if s.active > 0 { all / 2 } else { all }.clamp(1, max.max(1));
            st.lent.insert(server_id.to_string(), n);
            st.wake();
            n
        });
        let lease = Lease { engine: self.clone(), server_id: server_id.to_string(), count };
        for _ in 0..50 {
            let free = self.with(|st| st.servers.iter().find(|s| s.cfg.id == server_id).is_none_or(|s| s.live + count <= s.cfg.connections));
            if free {
                break;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        lease
    }

    // ------------------------------------------------------------ Jobs hinzufügen
    pub async fn add_nzb(&self, xml: &str, file_name: &str, password: Option<String>, category: Option<String>, name: Option<String>, paused: bool) -> AResult<String> {
        self.enqueue(xml, file_name, password, category, name, paused, None).await
    }

    #[allow(clippy::too_many_arguments)]
    async fn enqueue(&self, xml: &str, file_name: &str, password: Option<String>, category: Option<String>, name: Option<String>, paused: bool, receipt: Option<WatchImport>) -> AResult<String> {
        let doc = compat::parse_nzb(xml).map_err(AppError::bad)?;
        if doc.files.is_empty() {
            return Err(AppError::bad("Die NZB enthält keine Dateien"));
        }
        let fname = if file_name.is_empty() { "download" } else { file_name };
        let base_full = Path::new(fname).file_name().map(|s| s.to_string_lossy().into_owned()).unwrap_or_else(|| "download".into());
        let mut base = strip_nzb_ext(&base_full).to_string();
        let mut password = password.filter(|p| !p.is_empty());
        if let Some(start) = base.find("{{")
            && let Some(len) = base[start + 2..].find("}}").filter(|&l| l > 0) {
                let pw = base[start + 2..start + 2 + len].to_string();
                password = password.or(Some(pw));
                base = format!("{}{}", &base[..start], &base[start + 2 + len + 2..]).trim().to_string();
            }
        let password = password.or_else(|| doc.meta_first("password").map(str::to_string));
        let title = name.filter(|n| !n.is_empty()).or_else(|| doc.meta_first("title").map(str::to_string)).filter(|t| !t.is_empty());
        let job_name = sanitize_filename(title.as_deref().unwrap_or(if base.is_empty() { "download" } else { &base }), "download");
        let category = category.or_else(|| doc.meta_first("category").map(str::to_string));
        let jid = new_id();
        let xml_out = compat::serialize_nzb(&doc);
        // NZB-Kopie sicher schreiben (tmp + fsync + rename + Ordner-fsync), bevor eine Quittung gespeichert wird
        let nzb_path = data_dir().join("nzb").join(format!("{jid}.nzb"));
        tokio::task::spawn_blocking(move || nb_core::config::write_file_durable(&nzb_path, xml_out.as_bytes()))
            .await
            .map_err(std::io::Error::other)??;
        let job = self.with(|st| st.build_job(jid.clone(), job_name, doc, password.clone(), category, now_ms(), paused));
        let job = self.start_adopt_check(job, &[]).await;
        let (count, total) = (job.files.len(), job.files.iter().map(|f| f.total_bytes).sum::<u64>());
        let batch = receipt.is_some();
        self.with(|st| {
            st.jobs.push(job);
            if let Some(mut id) = receipt {
                id.job_id = Some(jid.clone());
                st.watch_pending.push(id);
                st.watch_rev += 1;
            }
        });
        if !batch {
            self.evaluate_space(None).await;
        }
        self.with(|st| {
            st.log(
                "info",
                format!(
                    "Hinzugefügt: {count} Dateien, {}{}",
                    format_bytes(total as f64),
                    if password.is_some() { ", mit Passwort" } else { "" }
                ),
                Some(&jid),
            );
            st.dirty = true;
            st.wake();
            st.emit(Event::Change);
        });
        Ok(jid)
    }

    pub async fn add_url(&self, url: &str, name: Option<String>) -> AResult<String> {
        let u = url::Url::parse(url).map_err(|_| AppError::bad("Ungültige URL"))?;
        if u.scheme() != "http" && u.scheme() != "https" {
            return Err(AppError::bad("Nur http/https-Links werden unterstützt"));
        }
        let client = crate::http::client(Duration::from_secs(60));
        // reqwest-Fehler enthalten sonst die URL samt API-Schlüssel
        let res = client.get(u.clone()).send().await.map_err(|e| AppError::new(502, format!("Download der NZB fehlgeschlagen: {}", e.without_url())))?;
        if !res.status().is_success() {
            return Err(AppError::new(502, format!("Download der NZB fehlgeschlagen: HTTP {}", res.status().as_u16())));
        }
        if res.content_length().unwrap_or(0) > 200 * 1024 * 1024 {
            return Err(AppError::bad("NZB ist zu groß"));
        }
        let cd = res.headers().get("content-disposition").and_then(|v| v.to_str().ok()).map(str::to_string);
        let text = res.text().await.map_err(|e| AppError::new(502, e.without_url().to_string()))?;
        let mut fname = name.filter(|n| !n.is_empty());
        if fname.is_none()
            && let Some(cd) = cd {
                fname = crate::http::content_disposition_filename(&cd);
            }
        let fname = fname.unwrap_or_else(|| {
            let last = u.path_segments().and_then(|mut s| s.next_back()).unwrap_or("").to_string();
            let dec = percent_encoding::percent_decode_str(&last).decode_utf8_lossy().into_owned();
            if dec.is_empty() { "download.nzb".into() } else { dec }
        });
        self.add_nzb(&text, &fname, None, None, None, false).await
    }

    // ------------------------------------------------------------ Steuerung
    pub fn set_paused(&self, p: bool) {
        self.with(|st| st.set_paused(p, None));
    }

    pub fn set_speed_limit(&self, bps: u64) {
        self.0.bucket.set_rate(bps);
        self.with(|st| {
            st.cfg.speed_limit_bps = bps;
            st.emit(Event::Config);
        });
    }

    pub fn pause_job(&self, jid: &str, p: bool) -> AResult<()> {
        self.with(|st| {
            let j = st.get_job(jid)?;
            j.paused = p;
            if !p {
                j.space_checked = false; // vor dem Weiterladen erst den Platz prüfen
            }
            if !j.status.is_post() {
                j.status = if p { JobStatus::Paused } else { JobStatus::Queued };
            }
            st.dirty = true;
            st.fx.push(Fx::RecheckSpace);
            st.wake();
            Ok(())
        })
    }

    pub fn move_job(&self, jid: &str, index: f64) -> AResult<()> {
        self.with(|st| {
            let pos = st.jobs.iter().position(|x| x.id == jid).ok_or_else(|| AppError::new(404, "Job nicht gefunden"))?;
            let j = st.jobs.remove(pos);
            let at = if index.is_finite() { index.round().max(0.0) as usize } else { 0 };
            let at = at.min(st.jobs.len());
            st.jobs.insert(at, j);
            st.dirty = true;
            st.fx.push(Fx::RecheckSpace);
            Ok(())
        })
    }

    pub fn update_job(&self, jid: &str, p: &Value) -> AResult<()> {
        self.with(|st| {
            let j = st.get_job(jid)?;
            if let Some(n) = p.get("name").and_then(Value::as_str)
                && !n.trim().is_empty() {
                    j.name = sanitize_filename(n.trim(), &j.name.clone());
                }
            if let Some(v) = p.get("password") {
                j.password = match v {
                    Value::String(s) if !s.is_empty() => Some(s.clone()),
                    Value::Null | Value::String(_) | Value::Bool(false) => None,
                    other => Some(other.to_string()),
                };
            }
            if let Some(v) = p.get("category") {
                j.category = match v {
                    Value::String(s) if !s.is_empty() => Some(s.clone()),
                    Value::Null | Value::String(_) | Value::Bool(false) => None,
                    other => Some(other.to_string()),
                };
            }
            st.dirty = true;
            Ok(())
        })
    }

    pub async fn delete_job(&self, jid: &str, delete_files: bool) -> AResult<()> {
        let pos_ok = self.with(|st| {
            let pos = st.jobs.iter().position(|x| x.id == jid);
            if let Some(p) = pos {
                st.jobs[p].deleted = true;
            }
            pos.is_some()
        });
        if !pos_ok {
            return Err(AppError::new(404, "Job nicht gefunden"));
        }
        // laufende Schreibvorgänge abwarten, dann Dateien schließen
        loop {
            let busy = self.with(|st| st.job(jid).map(|j| j.files.iter().any(|f| f.writes > 0)).unwrap_or(false));
            if !busy {
                break;
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        let job = self.with(|st| {
            let pos = st.jobs.iter().position(|x| x.id == jid)?;
            let mut j = st.jobs.remove(pos);
            st.post_queue.retain(|x| x != jid);
            st.mark_receipt_done(jid);
            for f in j.files.iter_mut() {
                f.handle = None;
            }
            Some(j)
        });
        let Some(job) = job else { return Ok(()) };
        if delete_files {
            let _ = std::fs::remove_dir_all(&job.dir);
        }
        let _ = std::fs::remove_file(data_dir().join("nzb").join(format!("{jid}.nzb")));
        // Protokoll-Eintrag mit Jobnamen (der Job ist schon entfernt)
        self.log("info", format!("[{}] Gelöscht{}", job.name, if delete_files { " (inkl. Dateien)" } else { "" }));
        self.with(|st| {
            st.dirty = true;
            st.fx.push(Fx::RecheckSpace);
        });
        self.save_now().await;
        Ok(())
    }

    pub fn export_nzb(&self, jid: &str) -> AResult<(String, String)> {
        self.with(|st| {
            let j = st.get_job(jid)?;
            let mut doc = j.nzb.clone();
            doc.meta.retain(|(k, _)| !k.eq_ignore_ascii_case("title"));
            doc.meta.push(("title".into(), vec![j.name.clone()]));
            if let Some(pw) = &j.password {
                doc.meta.retain(|(k, _)| !k.eq_ignore_ascii_case("password"));
                doc.meta.push(("password".into(), vec![pw.clone()]));
            }
            Ok((format!("{}.nzb", j.name), compat::serialize_nzb(&doc)))
        })
    }

    pub async fn retry_history(&self, hid: &str) -> AResult<String> {
        let h = self
            .with(|st| st.history.iter().find(|x| x.id == hid).cloned())
            .ok_or_else(|| AppError::new(404, "Eintrag nicht gefunden"))?;
        let p = data_dir().join("nzb").join(format!("{hid}.nzb"));
        if !p.exists() {
            return Err(AppError::bad("Die NZB dieses Eintrags ist nicht mehr vorhanden"));
        }
        let xml = std::fs::read_to_string(&p)?;
        self.with(|st| st.history.retain(|x| x.id != hid));
        let nid = self.add_nzb(&xml, &format!("{}.nzb", h.name), None, None, Some(h.name.clone()), false).await?;
        let _ = std::fs::remove_file(&p);
        Ok(nid)
    }

    pub fn delete_history(&self, hid: Option<&str>) {
        let removed: Vec<String> = self.with(|st| {
            let ids: Vec<String> = st.history.iter().filter(|x| hid.is_none_or(|h| x.id == h)).map(|x| x.id.clone()).collect();
            st.history.retain(|x| !ids.contains(&x.id));
            st.dirty = true;
            ids
        });
        for id in removed {
            let _ = std::fs::remove_file(data_dir().join("nzb").join(format!("{id}.nzb")));
        }
    }

    pub fn ignore_space(&self, jid: &str) -> AResult<()> {
        self.with(|st| {
            let j = st.get_job(jid)?;
            j.space_ignore = true;
            j.space_blocked = false;
            st.log("warn", "Speicherwarnung übergangen – lade trotzdem", Some(jid));
            st.dirty = true;
            st.wake();
            st.emit(Event::Change);
            Ok(())
        })
    }

    // ------------------------------------------------------------ Takt
    async fn tick(&self) {
        let save = self.with(|st| {
            st.speed_bps = self.0.bytes_window.swap(0, Ordering::Relaxed);
            if st.speed_bps > 0 {
                let (n, now) = (st.speed_bps, now_ms());
                st.stats.add_bytes(n, now.max(0) as u64);
                st.stats_dirty = true;
                if now - st.stats_saved_at >= STATS_SAVE_MS {
                    st.dirty = true;
                }
            }
            for j in st.jobs.iter_mut() {
                j.speed_bps = j.bytes_window;
                j.bytes_window = 0;
                if j.status == JobStatus::Downloading && j.active == 0 {
                    j.status = JobStatus::Queued; // claim() setzt es wieder
                }
            }
            st.emit(Event::Tick);
            st.check_dead_servers();
            let now = now_ms();
            st.dirty && now - st.last_save >= 3000 && now >= st.save_retry_at
        });
        if save {
            self.save_now().await;
        }
    }

    async fn check_disk(&self) {
        let cfg = self.config();
        let min = cfg.min_free_space_mb * 1024 * 1024;
        if let Some(v) = compat::volume_info(Path::new(&cfg.download_dir)) {
            let free = v.free;
            self.with(|st| {
                st.disk_free = Some(free);
                if min > 0 && free < min && !st.paused {
                    st.set_paused(true, Some(format!("Wenig freier Speicher ({})", format_bytes(free as f64))));
                } else if st.paused
                    && st.pause_reason.as_deref().is_some_and(|r| r.starts_with("Wenig freier Speicher"))
                    && (free as f64) > min as f64 * 1.2
                {
                    st.set_paused(false, None);
                }
            });
        }
        self.evaluate_space(Some(min)).await;
    }

    /// Vorabprüfung: Reicht der Speicher für die Jobs in der Warteschlange (inkl. Entpacken)?
    async fn evaluate_space(&self, reserve: Option<u64>) {
        let (cfg, input, ids) = self.with(|st| {
            let input: Vec<compat::SpaceJob> = st
                .jobs
                .iter()
                .filter(|j| !j.paused && !j.deleted && !j.status.is_post() && !matches!(j.status, JobStatus::Done | JobStatus::Failed))
                .map(|j| {
                    let (mut remaining, mut total, mut archive) = (0u64, 0u64, 0u64);
                    for f in j.files.iter().filter(|f| !f.skipped) {
                        if !f.held {
                            remaining += f.total_bytes.saturating_sub(f.done_bytes + f.failed_bytes);
                        }
                        if f.is_par2 {
                            continue;
                        }
                        total += f.total_bytes;
                        let n = f.final_name.as_deref().or(f.subject_name.as_deref()).or(f.yenc_name.as_deref());
                        if compat::looks_like_archive(n) {
                            archive += f.total_bytes;
                        }
                    }
                    compat::SpaceJob {
                        id: j.id.clone(),
                        started: j.started.is_some(),
                        remaining,
                        total,
                        archive_bytes: archive,
                        ignore: j.space_ignore,
                    }
                })
                .collect();
            let ids: Vec<String> = st.jobs.iter().map(|j| j.id.clone()).collect();
            (st.cfg.clone(), input, ids)
        });
        let reserve = reserve.unwrap_or(cfg.min_free_space_mb * 1024 * 1024);
        let mark_checked = |me: &Engine| {
            me.with(|st| {
                for j in st.jobs.iter_mut().filter(|j| ids.contains(&j.id)) {
                    j.space_checked = true;
                }
                st.wake();
            })
        };
        let dl = compat::volume_info(Path::new(&cfg.download_dir));
        let Some(dl) = dl else {
            mark_checked(self);
            return;
        };
        let comp = compat::volume_info(Path::new(&cfg.complete_dir));
        let verdicts = compat::plan_space(
            input,
            dl.free,
            comp.as_ref().map(|c| c.free).unwrap_or(dl.free),
            comp.as_ref().is_none_or(|c| c.dev == dl.dev),
            reserve,
            cfg.post.extract,
            cfg.post.delete_archives,
        );
        self.with(|st| {
            let mut changed = false;
            let extract = st.cfg.post.extract;
            let (dl_dir, comp_dir) = (st.cfg.download_dir.clone(), st.cfg.complete_dir.clone());
            let mut logs: Vec<(&'static str, String, String)> = vec![];
            for j in st.jobs.iter_mut().filter(|j| ids.contains(&j.id)) {
                let v = verdicts.iter().find(|v| v.id == j.id);
                let block = v.is_some_and(|v| v.block);
                let note = v.map(|v| {
                    let at_dl = v.where_download;
                    let drive = drive_root(if at_dl { &dl_dir } else { &comp_dir });
                    let amounts = format!("benötigt ca. {}, frei {} auf {drive}", format_bytes(v.need as f64), format_bytes(v.free as f64));
                    if v.extract_only {
                        format!("Speicher reicht zum Laden, aber vermutlich nicht zum Entpacken ({amounts})")
                    } else {
                        format!("Nicht genug Speicherplatz ({amounts}{})", if extract && at_dl { ", inkl. Entpacken" } else { "" })
                    }
                });
                if block && !j.space_blocked {
                    logs.push(("warn", format!("{} – Download startet, sobald genug Platz frei ist", note.clone().unwrap_or_default()), j.id.clone()));
                } else if !block && j.space_blocked {
                    logs.push(("info", "Genug Speicherplatz frei – Download geht weiter".into(), j.id.clone()));
                } else if let Some(n) = &note
                    && !block && Some(n) != j.space_note.as_ref() && j.space_note.is_none() {
                        logs.push(("warn", n.clone(), j.id.clone()));
                    }
                if block != j.space_blocked || note != j.space_note {
                    changed = true;
                }
                j.space_blocked = block;
                j.space_note = note;
                j.space_checked = true;
            }
            for (l, m, id) in logs {
                st.log(l, m, Some(&id));
            }
            st.wake();
            if changed {
                st.emit(Event::Change);
            }
        });
    }

    /// Nach Änderungen an der Warteschlange den Platz neu bewerten (gebündelt).
    fn recheck_space(&self) {
        let go = {
            let mut st = self.0.st.lock().unwrap();
            if st.space_pending {
                false
            } else {
                st.space_pending = true;
                true
            }
        };
        if go {
            let me = self.clone();
            tokio::spawn(async move {
                tokio::time::sleep(Duration::from_millis(300)).await;
                me.0.st.lock().unwrap().space_pending = false;
                me.evaluate_space(None).await;
            });
        }
    }

    async fn scan_watch_dir(&self) {
        let dir = self.config().watch_dir;
        if dir.is_empty() {
            return;
        }
        let dir = PathBuf::from(dir);
        let scan_at = now_ms();
        let Ok(rd) = std::fs::read_dir(&dir) else { return };
        let mut added = 0usize;
        // neu aufgetauchte NZB (gegenüber dem letzten Durchgang) oder neu übernommene Datei: Abstand zurück auf 5 s
        let mut fresh_file = false;
        let mut seen = HashSet::new();
        // Pfade in watch-imported.json, erst bei der ersten neuen Datei gelesen
        let mut indexed: Option<HashSet<String>> = None;
        for e in rd.flatten() {
            let name = e.file_name().to_string_lossy().into_owned();
            if !e.file_type().map(|t| t.is_file()).unwrap_or(false) || !name.to_lowercase().ends_with(".nzb") {
                continue;
            }
            if !self.with(|st| st.watch_seen.contains(&name)) {
                fresh_file = true;
            }
            seen.insert(name.clone());
            let p = e.path();
            let fresh = e.metadata().and_then(|m| m.modified()).ok().and_then(|m| m.elapsed().ok()).is_some_and(|d| d < Duration::from_secs(2));
            if fresh {
                continue; // wird evtl. noch geschrieben
            }
            // Zuerst umbenennen, dann importieren: so wird jede NZB genau einmal übernommen,
            // auch wenn sich die Datei hinterher nicht als „hinzugefügt“ markieren lässt.
            let claimed = if name.len() > 237 {
                let folder = dir.join(WATCH_LONG_DIR);
                if let Err(err) = ensure_import_dir(&folder) {
                    self.warn_rename_once(&p, &name, &err);
                    continue;
                }
                folder.join(&name)
            } else {
                PathBuf::from(format!("{}.wird-hinzugefuegt", p.display()))
            };
            if claimed.symlink_metadata().is_ok() {
                if !self.clear_stale_marker(&p, &claimed, &name).await {
                    continue;
                }
            } else {
                let known = indexed.get_or_insert_with(|| load_watch_imports().into_iter().map(|x| x.path).collect());
                let known = known.contains(claimed.to_string_lossy().as_ref());
                if let Err(err) = self.forget_old_marker(&p, &claimed, known).await {
                    self.warn_rename_once(&p, &name, &err);
                    continue;
                }
            }
            if let Err(err) = std::fs::rename(&p, &claimed) {
                if err.kind() != std::io::ErrorKind::NotFound {
                    self.warn_rename_once(&p, &name, &err);
                }
                continue;
            }
            self.with(|st| {
                st.watch_warned.remove(&p);
                st.watch_warned.remove(&claimed);
            });
            fresh_file = true;
            if self.import_claimed(&p, &claimed, &name, false).await {
                added += 1;
            }
        }
        self.with(|st| st.watch_seen = seen);
        self.commit_imports(&dir, added, fresh_file, scan_at).await;
        remove_import_dir_if_empty(&dir);
    }

    fn warn_rename_once(&self, p: &Path, name: &str, err: &dyn std::fmt::Display) {
        if self.with(|st| st.watch_warned.insert(p.to_path_buf())) {
            self.log("warn", format!("Überwachter Ordner: {name}: kann nicht umbenannt werden ({err}) – NZB wird nicht übernommen"));
        }
    }

    /// Eine neue `x.nzb` trifft auf eine vorhandene Markierung. `true`: Markierung ist weg, die neue Datei
    /// kann übernommen werden.
    async fn clear_stale_marker(&self, p: &Path, claimed: &Path, name: &str) -> bool {
        // a) gehört zur laufenden Übernahme: in diesem Durchgang still überspringen
        let key = claimed.to_string_lossy();
        if self.with(|st| st.watch_pending.iter().any(|r| r.path == key)) {
            return false;
        }
        // b) schon übernommen (watch-imported.json): erst die Markierung archivieren
        if claimed.symlink_metadata().is_ok_and(|m| m.is_file())
            && let Some(id) = watch_import_id(claimed)
            && load_watch_imports().iter().any(|x| x.same_file(&id))
            && archive_watch_async(claimed, p, "hinzugefuegt", true).await.is_ok()
        {
            sync_watch_dirs(p.parent().unwrap_or(Path::new("."))).await;
            forget_watch_import(&id);
            return true;
        }
        // c) sonst einmal je Pfad warnen; der nächste Start stellt die Markierung ohnehin wieder her
        if self.with(|st| st.watch_warned.insert(p.to_path_buf())) {
            let cn = file_name_of(claimed);
            self.log("warn", format!("Überwachter Ordner: {name}: frühere Übernahme liegt noch als {cn} – neue Datei wird übersprungen"));
        }
        false
    }

    /// Vor dem Markieren einer neuen `x.nzb`, wenn am Zielpfad keine Markierung liegt: einen veralteten Nachweis und
    /// veraltete Quittungen für diesen Pfad entfernen. Sonst gälte die neue Datei nach einem Absturz zwischen Umbenennen
    /// und Speichern als schon übernommen. Ausnahme: Eine Quittung aus dem letzten Lauf für genau diese Datei (Größe,
    /// mtime) bleibt – dann ging nur das Umbenennen verloren (Stromausfall), der Auftrag ist schon da.
    /// Fehler: Der Zielpfad ist nicht abfragbar, die Datei wird in diesem Durchgang übersprungen.
    async fn forget_old_marker(&self, p: &Path, claimed: &Path, indexed: bool) -> std::io::Result<()> {
        let key = claimed.to_string_lossy();
        if !indexed && !self.with(|st| st.watch_pending.iter().any(|r| r.path == key)) {
            return Ok(());
        }
        match claimed.symlink_metadata() {
            Ok(_) => return Ok(()),
            Err(e) if is_missing(&e) => {}
            Err(e) => return Err(e),
        }
        if indexed {
            forget_watch_import_path(&key);
        }
        let cur = watch_import_id(p);
        let (stale, backoff) = self.with(|st| {
            let n = st.watch_pending.len();
            st.watch_pending.retain(|r| r.path != key || (r.restored && cur.as_ref().is_some_and(|c| c.size == r.size && c.mtime == r.mtime)));
            let stale = st.watch_pending.len() != n;
            if stale {
                st.watch_rev += 1;
                st.dirty = true;
            }
            (stale, st.save_failures > 0 && now_ms() < st.save_retry_at)
        });
        // vor dem Umbenennen sichern; klappt das nicht, bleibt nach einem Absturz die Warnung zur veränderten Markierung
        if stale && !backoff {
            self.save_now().await;
        }
        Ok(())
    }

    /// Beim Start: Hat die Markierung `p` (ursprünglich `name`) einen Nachweis in watch-imported.json? Dann ist sie
    /// schon übernommen. Es zählt der Pfad – auch eine inzwischen veränderte Markierung wird nicht erneut übernommen,
    /// sie bleibt mit ihrem Eintrag liegen (eine Warnung, wenn nicht schon eine Quittung für sie zuständig ist).
    fn known_watch_import(&self, imported: &[WatchImport], p: &Path, name: &str) -> bool {
        let key = p.to_string_lossy();
        if !imported.iter().any(|x| x.path == key) {
            return false;
        }
        if let Some(id) = watch_import_id(p)
            && !imported.iter().any(|x| x.same_file(&id))
            && self.with(|st| {
                !st.watch_pending.iter().any(|r| r.same_file(&id) || (r.restored && r.job_id.is_some() && r.path == id.path))
                    && st.watch_warned.insert(p.to_path_buf())
            })
        {
            let marker = file_name_of(p);
            self.log("warn", format!("Überwachter Ordner: {name}: frühere Übernahme liegt verändert als {marker} – wird nicht erneut übernommen"));
        }
        true
    }

    /// Importiert eine schon in `….nzb.wird-hinzugefuegt` (bzw. `.neobinz-import/…`) umbenannte NZB.
    /// Archiviert wird erst in [`Self::commit_imports`] nach dem Speichern; bei einem Fehler gleich als `….nzb.fehler`.
    /// `true`, wenn ein neuer Auftrag angelegt wurde.
    /// `startup`: nur aus [`Self::recover_watch_dir`] für Markierungen, die schon vor diesem Start da waren.
    async fn import_claimed(&self, orig: &Path, claimed: &Path, name: &str, startup: bool) -> bool {
        if !claimed.symlink_metadata().is_ok_and(|m| m.is_file()) {
            return false;
        }
        let Some(id) = watch_import_id(claimed) else { return false };
        // gleiche Datei schon unterwegs. Beim Start gilt eine Quittung mit bekanntem Auftrag aus queue.json schon bei
        // gleichem Pfad (weicht die Markierung ab, behandelt commit_imports sie wie B3: nicht archivieren, nicht erneut
        // übernehmen). In normalen Durchgängen zählen immer Pfad, Größe und mtime – eine neue gleichnamige NZB wird übernommen.
        if self.with(|st| {
            st.watch_pending.iter().any(|r| r.same_file(&id) || (startup && r.restored && r.job_id.is_some() && r.path == id.path))
        }) {
            return false;
        }
        let key = claimed.to_string_lossy();
        let lost = self.with(|st| {
            let n = st.watch_lost.len();
            st.watch_lost.retain(|r| r.path != key);
            n != st.watch_lost.len()
        });
        if lost {
            self.log("info", format!("Überwachter Ordner: {name}: Auftrag fehlte nach Neustart – wird erneut übernommen"));
        }
        let res = match std::fs::read(claimed) {
            Ok(b) => self.enqueue(&String::from_utf8_lossy(&b), name, None, None, None, false, Some(id)).await,
            Err(e) => Err(AppError::from(e)),
        };
        match res {
            Ok(_) => true,
            Err(err) => {
                self.log("error", format!("Überwachter Ordner: {name}: {err}"));
                if let Err(e) = archive_watch_async(claimed, orig, "fehler", false).await
                    && self.with(|st| st.watch_warned.insert(claimed.to_path_buf()))
                {
                    self.log("warn", format!("Überwachter Ordner: {name}: konnte nicht als .fehler abgelegt werden ({e})"));
                }
                false
            }
        }
    }

    // Auftrag und Quittung stehen im selben Snapshot. Erst danach die Quelle archivieren.
    // `fresh`: in diesem Durchgang ist eine neue Datei aufgetaucht oder übernommen worden; `scan_at`: Beginn des Durchgangs.
    async fn commit_imports(&self, dir: &Path, added: usize, fresh: bool, scan_at: i64) {
        if added > 0 {
            // eine Platzprüfung für alle neuen Aufträge des Durchgangs
            self.evaluate_space(None).await;
            if test_fast() {
                self.log("info", format!("Testmodus: gebündelte Platzprüfung für {added} Aufträge aus dem überwachten Ordner"));
            }
        }
        let pending = self.with(|st| st.watch_pending.clone());
        if pending.is_empty() {
            self.with(|st| {
                st.watch_retry_ms = 0;
                st.watch_retry_at = 0;
            });
            return;
        }
        // Offene Quittungen ohne Fortschritt: erneutes Archivieren und Schreiben mit wachsendem Abstand (5 s … 60 s).
        // Neue NZBs sind schon im normalen Takt übernommen; eine neue Datei setzt den Abstand zurück.
        let due = self.with(|st| {
            if fresh {
                st.watch_retry_ms = 0;
                st.watch_retry_at = 0;
            }
            scan_at + WATCH_RETRY_SLACK_MS >= st.watch_retry_at
        });
        if !due {
            return;
        }
        // Speicher-Backoff aktiv: nicht selbst speichern; archiviert wird nach dem nächsten erfolgreichen Speichern
        let (backoff, unsaved) = self.with(|st| (st.save_failures > 0 && now_ms() < st.save_retry_at, st.watch_saved_rev != st.watch_rev));
        // Auftrag und Quittung müssen im selben gespeicherten Stand stehen; unverändert wird nicht neu geschrieben
        if backoff || (unsaved && !self.save_now().await) {
            return;
        }
        let mut fallback = Vec::new();
        let mut retry = HashSet::new();
        for r in &pending {
            let p = Path::new(&r.path);
            let marker = file_name_of(p);
            match receipt_step(dir, r, &pending) {
                ReceiptStep::Done => {}
                ReceiptStep::Retry => {
                    retry.insert(r.path.clone());
                }
                ReceiptStep::Changed(cur, orig) => {
                    fallback.push(cur);
                    if self.with(|st| st.watch_warned.insert(p.to_path_buf())) {
                        self.log("warn", format!("Überwachter Ordner: {orig}: wurde während der Übernahme verändert – bleibt als {marker} liegen"));
                    }
                }
                // aus einem früheren Lauf (queue.json): ein schon vorhandenes identisches Archiv zählt als erledigt
                ReceiptStep::Archive(cur, orig) => {
                    if let Err(e) = archive_watch_async(p, &dir.join(&orig), "hinzugefuegt", r.restored).await {
                        fallback.push(cur);
                        if self.with(|st| st.watch_warned.insert(p.to_path_buf())) {
                            self.log("warn", format!("Überwachter Ordner: {orig}: übernommen, aber nicht umbenannt ({e}) – bleibt als {marker} liegen"));
                        }
                    }
                }
            }
        }
        // Die Quittung in queue.json bleibt gültig, bis der Ersatz dauerhaft gespeichert ist.
        if !fallback.is_empty() {
            let paths: Vec<_> = fallback.iter().map(|r| r.path.clone()).collect();
            let saved = tokio::task::spawn_blocking(move || remember_watch_imports(fallback)).await;
            let index = watch_imports_path();
            let err = match saved {
                Ok(Ok(())) => None,
                Ok(Err(e)) => Some(e.to_string()),
                Err(e) => Some(e.to_string()),
            };
            match err {
                None => {
                    self.with(|st| st.watch_warned.remove(&index));
                }
                Some(e) => {
                    retry.extend(paths);
                    if self.with(|st| st.watch_warned.insert(index)) {
                        self.log("warn", format!("Überwachter Ordner: watch-imported.json nicht gespeichert ({e}) – Quittungen bleiben in queue.json."));
                    }
                }
            }
        }
        // erst Ordner sichern (Link/rename und Löschen der Markierung), dann die Quittungen entfernen
        sync_watch_dirs(dir).await;
        self.with(|st| {
            let progress = finish_receipts(&mut st.watch_pending, &pending, &retry);
            if progress {
                st.watch_rev += 1;
                st.dirty = true;
            }
            // Rest bleibt offen und nichts wurde erledigt: Abstand verdoppeln; bei Fortschritt wieder 5 s
            if !retry.is_empty() && !progress {
                st.watch_retry_ms = next_watch_retry_ms(st.watch_retry_ms);
                st.watch_retry_at = scan_at + st.watch_retry_ms;
            } else {
                st.watch_retry_ms = 0;
                st.watch_retry_at = 0;
            }
        });
    }

    /// Einmal je Start: watch-imported.json aufräumen und liegen gebliebene Markierungen doch noch archivieren
    /// (siehe [`tidy_watch_imports`]). Das Archiv liegt sicher (Ordner-fsync), bevor die Liste neu geschrieben wird.
    async fn tidy_watch_imported(&self, dir: &Path) -> Vec<WatchImport> {
        let d = dir.to_path_buf();
        let res = tokio::task::spawn_blocking(move || {
            let list = load_watch_imports();
            let n = list.len();
            let (keep, failed) = tidy_watch_imports(&d, list);
            if keep.len() != n {
                // scheitert das Schreiben, räumt der nächste Start auf (die Markierungen sind dann weg)
                let _ = write_json_atomic(&watch_imports_path(), &keep);
            }
            (keep, failed)
        })
        .await;
        let Ok((keep, failed)) = res else { return load_watch_imports() };
        for (p, orig, e) in failed {
            if self.with(|st| st.watch_warned.insert(p.clone())) {
                let marker = file_name_of(&p);
                self.log("warn", format!("Überwachter Ordner: {orig}: übernommen, aber nicht umbenannt ({e}) – bleibt als {marker} liegen"));
            }
        }
        keep
    }

    /// Beim Start: NZBs, deren Import ein Absturz unterbrochen hat (`*.nzb.wird-hinzugefuegt`), einmal übernehmen.
    async fn recover_watch_dir(&self) {
        const SUFFIX: &str = ".wird-hinzugefuegt";
        let dir = self.config().watch_dir;
        if dir.is_empty() {
            self.with(|st| st.watch_lost.clear());
            return;
        }
        let dir = PathBuf::from(dir);
        // Reste eines abgebrochenen Kopier-Fallbacks (`<ziel>.neobinz-tmp`, `.<12 Hex>.neobinz-tmp`)
        remove_archive_tmp_files(&dir);
        let Ok(rd) = std::fs::read_dir(&dir) else {
            self.with(|st| st.watch_lost.clear());
            return;
        };
        let imported = self.tidy_watch_imported(&dir).await;
        let mut found: Vec<(PathBuf, String)> = vec![];
        for e in rd.flatten() {
            let fname = e.file_name().to_string_lossy().into_owned();
            let Some(orig) = fname.strip_suffix(SUFFIX) else { continue };
            if !e.file_type().is_ok_and(|t| t.is_file()) || !orig.to_lowercase().ends_with(".nzb") {
                continue;
            }
            // schon importiert, nur das Umbenennen hatte nicht geklappt
            let p = e.path();
            if self.known_watch_import(&imported, &p, orig) {
                continue;
            }
            found.push((p, orig.to_string()));
        }
        let long = dir.join(WATCH_LONG_DIR);
        if long.symlink_metadata().is_ok_and(|m| m.is_dir())
            && let Ok(entries) = std::fs::read_dir(&long)
        {
            for e in entries.flatten() {
                let name = e.file_name().to_string_lossy().into_owned();
                if e.file_type().is_ok_and(|t| t.is_file())
                    && name.to_lowercase().ends_with(".nzb")
                    && !self.known_watch_import(&imported, &e.path(), &name)
                {
                    found.push((e.path(), name));
                }
            }
        }
        found.sort();
        let mut added = 0usize;
        for (claimed, orig_name) in found {
            let orig = dir.join(&orig_name);
            if self.import_claimed(&orig, &claimed, &orig_name, true).await {
                added += 1;
            }
        }
        self.with(|st| st.watch_lost.clear());
        self.commit_imports(&dir, added, true, now_ms()).await;
        remove_import_dir_if_empty(&dir);
    }

    // ------------------------------------------------------------ Vorhandene Dateien übernehmen
    // Liegen von einem früheren oder abgebrochenen Versuch schon Dateien im Download-Ordner, werden
    // sie gegen die MD5-Prüfsummen aus der par2-Indexdatei geprüft und nur bei exakter Übereinstimmung
    // übernommen. Pro Datei wird dafür nur der erste Artikel geladen (erste 16 KiB = par2-Kennung).
    fn find_adopt_dirs(&self, job: &Job, also_used: &[PathBuf]) -> Vec<PathBuf> {
        let (download_dir, mut used): (String, HashSet<String>) = {
            let st = self.0.st.lock().unwrap();
            (
                st.cfg.download_dir.clone(),
                st.jobs.iter().filter(|j| j.id != job.id).map(|j| path_key(&j.dir)).collect(),
            )
        };
        used.extend(also_used.iter().map(|p| path_key(p)));
        used.remove(&path_key(&job.dir));
        let has_files = |d: &Path| {
            std::fs::read_dir(d)
                .map(|rd| {
                    rd.flatten().any(|e| {
                        e.file_type().map(|t| t.is_file()).unwrap_or(false) && !e.file_name().to_string_lossy().ends_with(".neobinz-part")
                    })
                })
                .unwrap_or(false)
        };
        let mut out = vec![];
        if has_files(&job.dir) {
            out.push(job.dir.clone());
        }
        let lname = job.name.to_lowercase();
        let lbase = job_dir_base(&job.name).to_lowercase();
        if let Ok(rd) = std::fs::read_dir(&download_dir) {
            for e in rd.flatten() {
                if !e.file_type().map(|t| t.is_dir()).unwrap_or(false) {
                    continue;
                }
                let n = e.file_name().to_string_lossy().to_lowercase();
                if !is_adopt_candidate(&n, &lname, &lbase) {
                    continue;
                }
                let d = e.path();
                if path_key(&d) == path_key(&job.dir) || used.contains(&path_key(&d)) {
                    continue;
                }
                if has_files(&d) {
                    out.push(d);
                }
            }
        }
        out
    }

    fn existing_files_of(job: &mut Job) -> Vec<(PathBuf, u64)> {
        if let Some(e) = &job.existing {
            return e.clone();
        }
        let (dirs, own) = Self::existing_scan_input(job);
        let list = Self::scan_existing(&dirs, &own);
        job.existing = Some(list.clone());
        list
    }

    fn existing_scan_input(job: &Job) -> (Vec<PathBuf>, HashSet<String>) {
        let own: HashSet<String> =
            job.files.iter().filter(|f| f.finished).filter_map(|f| f.final_name.as_ref()).map(|n| path_key(&job.dir.join(n))).collect();
        (job.adopt_dirs.clone(), own)
    }

    /// Liest die Übernahme-Ordner (Dateisystem – nicht unter der Engine-Sperre aufrufen).
    fn scan_existing(dirs: &[PathBuf], own: &HashSet<String>) -> Vec<(PathBuf, u64)> {
        let mut list = vec![];
        for d in dirs {
            let Ok(rd) = std::fs::read_dir(d) else { continue };
            for e in rd.flatten() {
                let name = e.file_name().to_string_lossy().into_owned();
                if !e.file_type().map(|t| t.is_file()).unwrap_or(false) || name.ends_with(".neobinz-part") {
                    continue;
                }
                let p = e.path();
                if own.contains(&path_key(&p)) {
                    continue;
                }
                if let Ok(m) = e.metadata() {
                    list.push((p, m.len()));
                }
            }
        }
        list
    }

    /// Prüft vor dem Einreihen (bzw. beim Wiederherstellen), ob schon Dateien vorliegen.
    async fn start_adopt_check(&self, mut job: Job, also_used: &[PathBuf]) -> Job {
        job.adopt_dirs = self.find_adopt_dirs(&job, also_used);
        if job.adopt_dirs.is_empty() {
            return job;
        }
        // par2-Dateien des früheren Versuchs liefern die Prüfsummen (auch bei verschleierten Namen)
        for (p, _) in Self::existing_files_of(&mut job) {
            if !compat::is_par2_file(&p) {
                continue;
            }
            if let Ok(entries) = compat::parse_par2_file(&p) {
                State::add_entries(&mut job, entries);
            }
        }
        if job.par2_entries.as_ref().is_none_or(|e| e.is_empty()) && !job.files.iter().any(|f| f.is_par2 && !f.is_recovery) {
            job.adopt_dirs.clear();
            job.existing = None;
            return job;
        }
        let mut n = 0;
        for f in job.files.iter_mut() {
            if f.is_par2 || f.finished || f.held || f.skipped || f.seg_done > 0 || f.seg_failed > 0 {
                continue;
            }
            f.checking = true;
            n += 1;
        }
        if n > 0 {
            job.check_total = n;
            State::check_message(&mut job);
            let dirs: Vec<String> = job.adopt_dirs.iter().map(|d| d.to_string_lossy().into_owned()).collect();
            let msg = format!("Vorhandene Dateien gefunden ({}) – sie werden per par2-Prüfsumme geprüft statt neu geladen", dirs.join(", "));
            job.log.push_back(format!("{} {}", local_time(), msg));
            let full = format!("[{}] {}", job.name, msg);
            self.with(|st| {
                let e = LogEntry { time: now_ms(), level: "info", msg: full };
                st.logs.push_back(e.clone());
                st.emit(Event::Log(e));
            });
        }
        job
    }

    async fn on_index_done(&self, jid: &str) {
        let todo = self.with(|st| {
            let j = st.job_mut(jid)?;
            if j.adopt_dirs.is_empty() || !j.files.iter().any(|f| f.checking) {
                return None;
            }
            let index: Vec<&JobFile> = j.files.iter().filter(|f| f.is_par2 && !f.is_recovery).collect();
            if !index.iter().all(|f| f.finished) {
                return None;
            }
            let paths: Vec<PathBuf> = index.iter().filter_map(|f| f.final_name.as_ref()).map(|n| j.dir.join(n)).collect();
            Some(paths)
        });
        let Some(paths) = todo else { return };
        let mut found = vec![];
        for p in paths {
            if let Ok(e) = compat::parse_par2_file(&p) {
                found.push(e);
            }
        }
        let checking: Vec<usize> = self.with(|st| {
            let Some(j) = st.job_mut(jid) else { return vec![] };
            for e in found {
                State::add_entries(j, e);
            }
            if j.par2_entries.is_none() {
                j.par2_entries = Some(vec![]);
            }
            j.files.iter().enumerate().filter(|(_, f)| f.checking).map(|(i, _)| i).collect()
        });
        for fi in checking {
            // ein Fehler bei einer Datei darf den Abschluss des Jobs nicht blockieren
            if let Err(e) = self.try_adopt(jid, fi).await {
                self.log_job("warn", format!("Prüfung vorhandener Datei: {e}"), jid);
                self.with(|st| st.end_check(jid, fi));
            }
        }
    }

    fn try_adopt<'a>(&'a self, jid: &'a str, fi: usize) -> std::pin::Pin<Box<dyn std::future::Future<Output = AResult<()>> + Send + 'a>> {
        Box::pin(self.try_adopt_impl(jid, fi))
    }

    async fn try_adopt_impl(&self, jid: &str, fi: usize) -> AResult<()> {
        enum Step {
            Stop,
            End,
            Go(PathBuf, Vec<Par2FileEntry>),
        }
        let step = self.with(|st| {
            let Some(j) = st.job_mut(jid) else { return Step::Stop };
            let deleted = j.deleted;
            let index_pending = State::index_pending(j);
            let has_entries = j.par2_entries.is_some();
            let f = &mut j.files[fi];
            if !f.checking || f.finished || deleted {
                return Step::Stop;
            }
            if f.adopt_busy {
                f.adopt_again = true;
                return Step::Stop;
            }
            if f.status[0] == FAILED {
                return Step::End;
            }
            if f.status[0] != DONE {
                return Step::Stop; // auf Segment 0 warten
            }
            if !has_entries {
                return if index_pending { Step::Stop } else { Step::End };
            }
            f.adopt_busy = true;
            let part = Self::part_path(&j.dir, f.index);
            Step::Go(part, j.par2_entries.clone().unwrap_or_default())
        });
        let (part, entries) = match step {
            Step::Stop => return Ok(()),
            Step::End => {
                self.with(|st| st.end_check(jid, fi));
                return Ok(());
            }
            Step::Go(p, e) => (p, e),
        };
        let result = self.try_adopt_inner(jid, fi, &part, &entries).await;
        let again = self.with(|st| {
            let Some(j) = st.job_mut(jid) else { return false };
            let f = &mut j.files[fi];
            f.adopt_busy = false;
            std::mem::take(&mut f.adopt_again)
        });
        if again {
            let me = self.clone();
            let j = jid.to_string();
            tokio::spawn(async move {
                if let Err(e) = me.try_adopt(&j, fi).await {
                    me.log_job("warn", format!("Prüfung vorhandener Datei: {e}"), &j);
                    me.with(|st| st.end_check(&j, fi));
                }
            });
        }
        result
    }

    async fn try_adopt_inner(&self, jid: &str, fi: usize, part: &Path, entries: &[Par2FileEntry]) -> AResult<()> {
        self.wait_writes(jid, fi).await;
        let finished = self.with(|st| st.job(jid).map(|j| j.files[fi].finished).unwrap_or(true));
        if finished {
            self.with(|st| st.end_check(jid, fi));
            return Ok(());
        }
        // Kennung der Datei aus dem ersten Artikel: MD5 der ersten 16 KiB
        let p = part.to_path_buf();
        let head = tokio::task::spawn_blocking(move || read_head(&p, 16384)).await.map_err(|e| AppError::internal(e.to_string()))??;
        let n = head.len() as u64;
        let h16 = if n >= 16384 { Some(md5_hex(&head)) } else { None };
        let matches: Vec<&Par2FileEntry> = entries
            .iter()
            .filter(|e| {
                if e.size >= 16384 {
                    h16.as_deref() == Some(e.md5_16k.as_str())
                } else {
                    n >= e.size && md5_hex(&head[..e.size as usize]) == e.md5_16k
                }
            })
            .collect();
        for e in matches {
            let cached = self.with(|st| st.job(jid).map(|j| j.existing.clone().ok_or_else(|| Self::existing_scan_input(j))));
            let list = match cached {
                None => Vec::new(),
                Some(Ok(l)) => l,
                Some(Err((dirs, own))) => {
                    // Ordner außerhalb der Sperre lesen (langsame Laufwerke blockieren sonst alles)
                    let l = tokio::task::spawn_blocking(move || Self::scan_existing(&dirs, &own)).await.unwrap_or_default();
                    self.with(|st| st.job_mut(jid).map(|j| j.existing.get_or_insert(l).clone()).unwrap_or_default())
                }
            };
            let mut cands: Vec<PathBuf> = list.iter().filter(|(_, s)| *s == e.size).map(|(p, _)| p.clone()).collect();
            cands.sort_by_key(|p| p.file_name().map(|n| n.to_string_lossy() != e.name).unwrap_or(true));
            for c in cands {
                let (c2, e16, emd5) = (c.clone(), e.md5_16k.clone(), e.md5.clone());
                let ok = tokio::task::spawn_blocking(move || {
                    let Ok((m16, _)) = compat::md5_first_16k(&c2) else { return false };
                    if m16 != e16 {
                        return false;
                    }
                    md5_file(&c2).map(|m| m == emd5).unwrap_or(false)
                })
                .await
                .unwrap_or(false);
                if !ok {
                    continue;
                }
                let still = self.with(|st| st.job(jid).is_some_and(|j| !j.deleted && j.files[fi].checking));
                if !still {
                    return Ok(());
                }
                self.adopt_file(jid, fi, e, &c).await?;
                self.with(|st| {
                    if let Some(j) = st.job_mut(jid)
                        && let Some(list) = j.existing.as_mut() {
                            list.retain(|(p, _)| p != &c);
                        }
                });
                return Ok(());
            }
        }
        // sonst auf den par2-Index der NZB warten
        self.with(|st| {
            let pending = st.job(jid).map(State::index_pending).unwrap_or(false);
            if !pending {
                st.end_check(jid, fi);
            }
        });
        Ok(())
    }

    async fn adopt_file(&self, jid: &str, fi: usize, e: &Par2FileEntry, src: &Path) -> AResult<()> {
        // „fertig“ erst nach dem Verschieben setzen – sonst kann die Nachbearbeitung starten, während
        // die Datei (bei anderem Laufwerk: kopiert) noch unterwegs ist. f.checking hält den Download an.
        let info = self.with(|st| {
            let j = st.job_mut(jid)?;
            let dir = j.dir.clone();
            let f = &mut j.files[fi];
            f.handle = None;
            Some((dir, f.index))
        });
        let Some((dir, index)) = info else { return Ok(()) };
        let _ = std::fs::remove_file(Self::part_path(&dir, index));
        let same_dir = src.parent().map(path_key) == Some(path_key(&dir));
        let name = if same_dir {
            src.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default()
        } else {
            std::fs::create_dir_all(&dir)?;
            let (n, reserved) = reserve_unique_name(&dir, &sanitize_filename(&e.name, &format!("datei{index}")));
            let (s, t) = (src.to_path_buf(), dir.join(&n));
            tokio::task::spawn_blocking(move || move_file(&s, &t)).await.map_err(|e| AppError::internal(e.to_string()))??;
            drop(reserved);
            n
        };
        let size = e.size;
        let src_dir = src.parent().map(Path::to_path_buf);
        self.with(|st| {
            let Some(j) = st.job_mut(jid) else { return };
            if j.deleted {
                return;
            }
            let f = &mut j.files[fi];
            f.finished = true;
            f.status.fill(DONE);
            f.seg_done = f.status.len();
            f.done_bytes = f.total_bytes;
            f.seg_failed = 0;
            f.failed_bytes = 0;
            f.crc_errors = 0;
            f.file_size = Some(size);
            f.final_name = Some(name.clone());
            f.md5ok = true;
            j.retry.retain(|(x, _)| *x != fi);
            // nur Ordner, aus denen wirklich übernommen wurde, werden später aufgeräumt
            if let Some(parent) = src_dir.as_ref()
                && !j.adopted_dirs.iter().any(|d| path_key(d) == path_key(parent))
            {
                j.adopted_dirs.push(parent.clone());
            }
            st.log("info", format!("{name}: schon vorhanden und per MD5 bestätigt – wird nicht neu geladen"), Some(jid));
            st.end_check(jid, fi);
            st.check_job_progress(jid);
        });
        Ok(())
    }

    /// Nach erfolgreichem Abschluss: Ordner früherer Versuche, aus denen Dateien übernommen wurden, entfernen.
    /// Eigene Auftragsordner (`Name.<12 Hex>` mit genau diesem Namen) auch dann, wenn nur noch par2-Dateien und
    /// `.neobinz-part`-Reste darin liegen; fremde Ordner nur, wenn sie leer sind.
    async fn cleanup_adopt_leftovers(&self, jid: &str, adopt: &[PathBuf], job_dir: &Path) {
        let (used, name) = self.with(|st| {
            (
                st.jobs.iter().filter(|j| j.id != jid).map(|j| path_key(&j.dir)).collect::<Vec<_>>(),
                st.history.iter().find(|h| h.id == jid).map(|h| h.name.clone()).unwrap_or_default(),
            )
        });
        for d in adopt {
            if path_key(d) == path_key(job_dir) || used.contains(&path_key(d)) {
                continue;
            }
            let own = is_same_job_dir(d, job_dir);
            let d2 = d.clone();
            let n = tokio::task::spawn_blocking(move || {
                let n = if own { remove_par2_leftovers(&d2) } else { 0 };
                let _ = std::fs::remove_dir(&d2);
                n
            })
            .await
            .unwrap_or(0);
            if n > 0 {
                self.log("info", format!("[{name}] Reste des früheren Versuchs entfernt ({n} par2-Dateien in {})", d.display()));
            }
        }
    }

    /// Option „alles aufräumen“: nach Erfolg die Ordner früherer Versuche desselben Downloads löschen.
    /// Eigene Auftragsordner (`Name.<12 Hex>` mit genau diesem Namen) werden ganz gelöscht; fremde Ordner,
    /// aus denen Dateien übernommen wurden (z. B. von Alt.Binz), nur entfernt, wenn sie danach leer sind.
    async fn cleanup_earlier_attempts(&self, jid: &str, adopt: &[PathBuf], job_dir: &Path, final_dir: &str) {
        use nb_core::util::{is_strictly_inside, is_within};
        let (dl, complete, used) = self.with(|st| {
            (
                PathBuf::from(&st.cfg.download_dir),
                PathBuf::from(&st.cfg.complete_dir),
                st.jobs.iter().filter(|j| j.id != jid).map(|j| j.dir.clone()).collect::<Vec<_>>(),
            )
        });
        let base = job_dir.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
        let prefix = strip_job_suffix(&base).to_lowercase();
        let is_own = |name: &str| strip_job_suffix(name).to_lowercase() == prefix && strip_job_suffix(name).len() < name.len();
        let mut cands: Vec<PathBuf> = adopt.to_vec();
        if let Ok(rd) = std::fs::read_dir(&dl) {
            for e in rd.flatten() {
                if e.file_type().map(|t| t.is_dir()).unwrap_or(false) && is_own(&e.file_name().to_string_lossy()) {
                    cands.push(e.path());
                }
            }
        }
        let mut seen = HashSet::new();
        let protect: Vec<PathBuf> = [PathBuf::from(final_dir), complete, dl.clone()].into_iter().filter(|p| !p.as_os_str().is_empty()).collect();
        let name = self.with(|st| st.history.iter().find(|h| h.id == jid).map(|h| h.name.clone())).unwrap_or_default();
        for d in cands {
            if !seen.insert(path_key(&d)) {
                continue;
            }
            if used.iter().any(|u| path_key(u) == path_key(&d)) || !is_strictly_inside(&d, &dl) || protect.iter().any(|p| is_within(p, &d)) {
                continue;
            }
            let own = d.file_name().is_some_and(|n| is_own(&n.to_string_lossy()));
            let d2 = d.clone();
            let n = tokio::task::spawn_blocking(move || -> usize {
                let mut n = 0;
                if own {
                    fn count(p: &Path) -> usize {
                        std::fs::read_dir(p)
                            .map(|rd| rd.flatten().map(|e| if e.file_type().is_ok_and(|t| t.is_dir()) { count(&e.path()) } else { 1 }).sum())
                            .unwrap_or(0)
                    }
                    n = count(&d2);
                    let _ = std::fs::remove_dir_all(&d2);
                } else {
                    // fremder Ordner: keine Dateien löschen, nur leer gewordene Ordner entfernen
                    let _ = std::fs::remove_dir(&d2);
                }
                n
            })
            .await
            .unwrap_or(0);
            if n > 0 {
                self.log("info", format!("[{name}] Reste früherer Versuche gelöscht: {n} Datei(en) in {}", d.display()));
            }
        }
    }

    /// Dateien eines Verlaufseintrags endgültig löschen und den Eintrag entfernen. Nur Ordner, die
    /// unterhalb des Fertig- oder Download-Ordners liegen (nie diese Ordner selbst oder einen laufenden Auftrag).
    pub async fn delete_history_files(&self, hid: &str) -> AResult<String> {
        use nb_core::util::{is_strictly_inside, is_within};
        let (h, roots, jobs) = self.with(|st| {
            (
                st.history.iter().find(|x| x.id == hid).cloned(),
                [PathBuf::from(&st.cfg.complete_dir), PathBuf::from(&st.cfg.download_dir)],
                st.jobs.iter().map(|j| j.dir.clone()).collect::<Vec<_>>(),
            )
        });
        let h = h.ok_or_else(|| AppError::new(404, "Eintrag nicht gefunden"))?;
        let p = PathBuf::from(&h.path);
        if h.path.is_empty() || !roots.iter().any(|r| !r.as_os_str().is_empty() && is_strictly_inside(&p, r)) {
            return Err(AppError::bad("Ordner liegt nicht in einem Download-Ordner – bitte selbst löschen"));
        }
        if jobs.iter().any(|j| is_within(j, &p) || is_within(&p, j)) {
            return Err(AppError::new(409, "Ein laufender Auftrag nutzt diesen Ordner"));
        }
        let existed = p.exists();
        if existed {
            let p2 = p.clone();
            tokio::task::spawn_blocking(move || std::fs::remove_dir_all(&p2))
                .await
                .map_err(|e| AppError::internal(e.to_string()))?
                .map_err(|e| AppError::internal(format!("Löschen fehlgeschlagen: {e}")))?;
        }
        self.delete_history(Some(hid));
        let msg = if existed { format!("Dateien gelöscht: {}", p.display()) } else { format!("Ordner war nicht mehr vorhanden: {}", p.display()) };
        self.log("info", format!("[{}] {msg}", h.name));
        self.with(|st| st.emit(Event::Change));
        Ok(msg)
    }

    /// Leere Ordner früherer Versuche entfernen (nur wenn wirklich leer).
    async fn cleanup_adopt_dirs(&self, jid: &str) {
        let Some((dirs, own)) = self.with(|st| st.job(jid).map(|j| (j.adopt_dirs.clone(), j.dir.clone()))) else { return };
        for d in dirs {
            if path_key(&d) == path_key(&own) {
                continue;
            }
            if std::fs::read_dir(&d).map(|mut r| r.next().is_none()).unwrap_or(false) {
                let _ = std::fs::remove_dir(&d);
            }
        }
    }

    // ------------------------------------------------------------ Persistenz
    pub async fn save_now(&self) -> bool {
        let _g = self.0.save_lock.lock().await;
        let (queue, history, stats, watch_rev) = self.with(|st| {
            st.dirty = false;
            st.last_save = now_ms();
            let stats = std::mem::take(&mut st.stats_dirty).then(|| st.stats.to_value());
            (st.snapshot_queue(), serde_json::to_value(&st.history).unwrap_or(Value::Array(vec![])), stats, st.watch_rev)
        });
        let had_stats = stats.is_some();
        let dir = data_dir();
        let res = tokio::task::spawn_blocking(move || -> std::io::Result<()> {
            write_json_atomic(&dir.join("queue.json"), &queue)?;
            write_json_atomic(&dir.join("history.json"), &history)?;
            if let Some(s) = stats {
                write_json_atomic(&dir.join("stats.json"), &s)?;
            }
            Ok(())
        })
        .await;
        let err = match res {
            Ok(Ok(())) => None,
            Ok(Err(e)) => Some(e.to_string()),
            Err(e) => Some(e.to_string()),
        };
        let saved = err.is_none();
        self.with(|st| match err {
            None => {
                if had_stats {
                    st.stats_saved_at = now_ms();
                }
                if st.save_failures > 0 {
                    let n = st.save_failures;
                    st.log("info", format!("Speichern wieder möglich (nach {n} Fehlversuchen)"), None);
                }
                st.save_failures = 0;
                st.save_backoff = 0;
                st.save_retry_at = 0;
                st.watch_saved_rev = st.watch_saved_rev.max(watch_rev);
            }
            Some(e) => {
                // nichts verlieren: erneut versuchen (3 s, 6 s, 12 s … höchstens 60 s), nur den ersten Fehler melden
                st.dirty = true;
                st.stats_dirty |= had_stats;
                st.save_backoff = if st.save_backoff == 0 { 3000 } else { (st.save_backoff * 2).min(60_000) };
                st.save_retry_at = now_ms() + st.save_backoff;
                if st.save_failures == 0 {
                    st.log("error", format!("Speichern fehlgeschlagen: {e}"), None);
                }
                st.save_failures += 1;
            }
        });
        saved
    }

    /// Download-Statistik für die API (Summe und Monate, neuester zuerst).
    pub fn stats_view(&self) -> Value {
        self.with(|st| st.stats.view())
    }

    /// Statistik als Datei-Inhalt (für den Export).
    pub fn stats_value(&self) -> Value {
        self.with(|st| st.stats.to_value())
    }

    /// Importierte Statistik übernehmen (je Monat der größere Wert).
    pub fn import_stats(&self, s: &Stats) {
        self.with(|st| {
            st.stats.merge(s);
            st.stats_dirty = true;
            st.dirty = true;
        });
    }

    async fn load_state(&self) {
        let dir = data_dir();
        if let Some(Value::Array(h)) = nb_core::config::read_json(&dir.join("history.json")) {
            let hist: Vec<HistoryView> = h.into_iter().filter_map(|v| serde_json::from_value(v).ok()).collect();
            self.with(|st| st.history = hist);
        }
        match nb_core::config::read_json(&dir.join("stats.json")).as_ref().and_then(Stats::from_value) {
            Some(s) => self.with(|st| st.stats = s),
            None => {
                // erste Statistik (Update von einer älteren Version): aus dem bisherigen Verlauf füllen
                let hist = self.with(|st| serde_json::to_value(&st.history).ok());
                let list = hist.as_ref().and_then(Value::as_array).cloned().unwrap_or_default();
                let s = Stats::seed_from_history(&list, now_ms().max(0) as u64);
                // Beginn der Aufzeichnung gleich festhalten (sonst beim nächsten Speichern)
                let ok = write_json_atomic(&dir.join("stats.json"), &s.to_value()).is_ok();
                self.with(|st| {
                    st.stats = s;
                    st.stats_dirty = !ok;
                    st.stats_saved_at = if ok { now_ms() } else { 0 };
                });
            }
        }
        let Some(q) = nb_core::config::read_json(&dir.join("queue.json")) else { return };
        let Some(jobs) = q.get("jobs").and_then(Value::as_array) else { return };
        let all_dirs: Vec<PathBuf> = jobs.iter().filter_map(|j| j.get("dir").and_then(Value::as_str)).map(PathBuf::from).collect();
        let b64 = base64::engine::general_purpose::STANDARD;
        // tried-Bits gehören zur gespeicherten Serverliste; passt sie nicht (mehr), werden sie verworfen
        let saved_ids: Option<Vec<String>> =
            q.get("serverIds").and_then(Value::as_array).map(|a| a.iter().map(|v| v.as_str().unwrap_or("").to_string()).collect());
        let reset_tried = saved_ids.as_ref() != Some(&self.with(|st| st.tried_ids.clone()));
        for sj in jobs {
            let sname = sj.get("name").and_then(Value::as_str).unwrap_or("").to_string();
            match self.restore_job(sj, &dir, &all_dirs, &b64, reset_tried).await {
                Ok(()) => {}
                Err(e) => self.log("error", format!("Job „{sname}“ konnte nicht wiederhergestellt werden: {e}")),
            }
        }
        if q.get("paused").and_then(Value::as_bool) == Some(true) {
            self.with(|st| st.paused = true);
        }
        // Quittungen gelten nur, wenn ihr Auftrag geladen wurde; ohne `jobId` (0.6.2) wie bisher immer
        let receipts: Vec<WatchImport> = q
            .get("watchPending")
            .and_then(Value::as_array)
            .map(|a| a.iter().filter_map(WatchImport::from_receipt).collect())
            .unwrap_or_default();
        self.with(|st| {
            for mut r in receipts {
                let known = r.job_done
                    || r.job_id.as_ref().is_none_or(|id| st.jobs.iter().any(|j| &j.id == id) || st.history.iter().any(|h| &h.id == id));
                if known {
                    r.restored = true;
                    st.watch_pending.push(r);
                } else {
                    st.watch_lost.push(r);
                }
            }
        });
    }

    async fn restore_job(&self, sj: &Value, dir: &Path, all_dirs: &[PathBuf], b64: &base64::engine::GeneralPurpose, reset_tried: bool) -> AResult<()> {
        let s = |k: &str| sj.get(k).and_then(Value::as_str).map(str::to_string);
        let id = s("id").ok_or_else(|| AppError::bad("ID fehlt"))?;
        let xml = std::fs::read_to_string(dir.join("nzb").join(format!("{id}.nzb")))?;
        let doc = compat::parse_nzb(&xml).map_err(AppError::bad)?;
        let paused = sj.get("paused").and_then(Value::as_bool).unwrap_or(false);
        let added = sj.get("added").and_then(Value::as_i64).unwrap_or_else(now_ms);
        let mut job = self.with(|st| st.build_job(id.clone(), s("name").unwrap_or_default(), doc, s("password"), s("category"), added, paused));
        if let Some(d) = s("dir") {
            job.dir = PathBuf::from(d);
        }
        job.started = sj.get("started").and_then(Value::as_i64);
        let flag = |k: &str| sj.get(k).and_then(Value::as_bool).unwrap_or(false);
        job.recovery_unheld = flag("recoveryUnheld");
        job.post_retried = flag("postRetried");
        job.space_ignore = flag("spaceIgnore");
        let empty = vec![];
        for sf in sj.get("files").and_then(Value::as_array).unwrap_or(&empty) {
            let Some(idx) = sf.get("index").and_then(Value::as_u64) else { continue };
            let Some(fi) = job.files.iter().position(|f| f.index as u64 == idx) else { continue };
            let jdir = job.dir.clone();
            let f = &mut job.files[fi];
            f.yenc_name = sf.get("yencName").and_then(Value::as_str).map(str::to_string);
            f.file_size = sf.get("fileSize").and_then(Value::as_u64);
            f.held = sf.get("held").and_then(Value::as_bool).unwrap_or(false);
            f.skipped = sf.get("skipped").and_then(Value::as_bool).unwrap_or(false);
            f.finished = sf.get("finished").and_then(Value::as_bool).unwrap_or(false);
            f.final_name = sf.get("finalName").and_then(Value::as_str).map(str::to_string);
            f.crc_errors = sf.get("crcErrors").and_then(Value::as_u64).unwrap_or(0) as u32;
            f.md5ok = sf.get("md5ok").and_then(Value::as_bool).unwrap_or(false);
            f.complete_error = sf.get("completeError").and_then(Value::as_str).map(str::to_string);
            if let Some(st) = sf.get("status").and_then(Value::as_str).and_then(|t| b64.decode(t).ok())
                && st.len() == f.status.len() {
                    f.status.copy_from_slice(&st);
                }
            if let Some(tr) = sf.get("tried").and_then(Value::as_str).and_then(|t| b64.decode(t).ok())
                && tr.len() == f.tried.len() * 4
                && (!reset_tried || f.finished) {
                    for (i, c) in tr.as_chunks::<4>().0.iter().enumerate() {
                        f.tried[i] = u32::from_le_bytes([c[0], c[1], c[2], c[3]]);
                    }
                }
            // „fertig“, aber nie umbenannt (Absturz beim Fertigstellen bzw. ältere Version): erneut fertigstellen.
            // Vor der Prüfung unten, damit eine schon umbenannte Datei (Teildatei fehlt) erkannt wird.
            let unnamed = f.finished && f.final_name.is_none() && f.complete_error.is_none() && f.status.contains(&DONE);
            if unnamed {
                f.finished = false;
            }
            // Wurde eine Teildatei gelöscht? Dann alle „fertig“-Segmente zurücksetzen
            if !f.finished && !Self::part_path(&jdir, f.index).exists() {
                // Absturz zwischen Umbenennen und Speichern? Dann liegt die fertige Datei schon da.
                let nm = choose_name(f);
                let size = std::fs::metadata(jdir.join(&nm)).map(|m| m.len()).ok();
                if f.file_size.is_some() && size == f.file_size {
                    for x in f.status.iter_mut() {
                        if *x != FAILED {
                            *x = DONE;
                        }
                    }
                    f.finished = true;
                    f.final_name = Some(nm);
                } else if unnamed {
                    // Artikel waren alle da, die Datei ist aber weder als Teil noch fertig vorhanden
                    f.finished = true;
                    f.complete_error = Some("Teildatei fehlt".into());
                } else {
                    f.status.fill(PENDING);
                }
            }
            for s in 0..f.status.len() {
                let b = f.nzb.segments[s].bytes;
                match f.status[s] {
                    DONE => {
                        f.seg_done += 1;
                        f.done_bytes += b;
                    }
                    FAILED => {
                        f.seg_failed += 1;
                        f.failed_bytes += b;
                    }
                    _ => {
                        f.status[s] = PENDING;
                        if f.tried[s] != 0 {
                            job.retry.push((fi, s));
                        }
                    }
                }
            }
        }
        if job.paused {
            job.status = JobStatus::Paused;
        }
        let job = self.start_adopt_check(job, all_dirs).await;
        let index_done = job.files.iter().any(|x| x.is_par2 && !x.is_recovery) && job.files.iter().all(|x| !x.is_par2 || x.is_recovery || x.finished);
        // alle Artikel da, Datei aber noch nicht fertiggestellt → jetzt nachholen
        let to_complete: Vec<usize> = job
            .files
            .iter()
            .enumerate()
            .filter(|(_, f)| !f.finished && !f.checking && f.seg_count() > 0 && f.seg_done + f.seg_failed == f.seg_count())
            .map(|(i, _)| i)
            .collect();
        self.with(|st| {
            st.jobs.push(job);
            for fi in to_complete {
                st.fx.push(Fx::CompleteFile(id.clone(), fi));
            }
        });
        if index_done {
            self.on_index_done(&id).await;
        }
        Ok(())
    }
}

/// Fehlerarten beim Laden eines Artikels.
pub enum WorkErr {
    /// Artikel fehlt/defekt auf diesem Server (430/423, Dekodierfehler)
    NotFound,
    /// Fehler des Artikels: BODY-Antwort weder 222 noch 430, Abbruch mitten im Rumpf (zählt gegen das Segment)
    Article { msg: String },
    /// Ungültige Message-ID in der NZB: sofort wie 430 (nächster Server bzw. FAILED), Verbindung bleibt
    BadId { msg: String },
    /// Verbindungs-, Anmelde- oder Serverfehler (zählt nie gegen das Segment; Server wird gesperrt)
    /// `rejected`: Server lehnte BODY nach erfolgreicher Anmeldung ab (Kontingent, Konto) – kein Verbindungslimit
    Conn { msg: String, code: Option<u16>, limit: bool, rejected: bool },
    /// Schreibfehler auf der Platte (Downloads werden pausiert)
    Disk { msg: String },
}

#[cfg(test)]
mod tests {
    use super::*;

    fn two_server_engine() -> Engine {
        let mut cfg = nb_core::config::default_config();
        cfg.servers = (0..2)
            .map(|i| ServerConfig {
                id: format!("id{i}"),
                name: format!("S{i}"),
                host: "127.0.0.1".into(),
                port: 1 + i as u16,
                ssl: false,
                reject_unauthorized: true,
                username: "u".into(),
                password: "p".into(),
                connections: 1,
                priority: i,
                enabled: true,
            })
            .collect();
        let e = Engine::new(cfg, std::env::temp_dir());
        e.start_workers(); // running = false: Worker enden sofort
        e
    }

    /// 0.6.4: einzelner alter Fehler beginnt eine neue Serie; Ausfall läuft ab; Probezeit; Ablehnungen.
    #[tokio::test]
    async fn fehlerserie_ausfall_probezeit_und_ablehnung() {
        let e = two_server_engine();
        e.with(|st| {
            let now = now_ms();
            st.servers[0].last_body_ok = now; // Hauptserver liefert
            // ein einzelner Fehler des Backups liegt lange zurück
            st.servers[1].fail_since = now - dead_after_ms() - 1000;
            st.servers[1].last_fail_at = now - series_gap_ms() - 1000;
            st.check_dead_servers();
            assert!(!st.servers[1].dead, "alte Einzelfehler sind keine Serie");
            assert_eq!(st.servers[1].fail_since, 0);
            // durchgehende Serie über die Ausfallzeit
            st.servers[1].fail_since = now - dead_after_ms() - 1000;
            st.servers[1].last_fail_at = now - 500;
            st.check_dead_servers();
            assert!(st.servers[1].dead);
            let until = st.servers[1].dead_until;
            st.expire_dead(until + 1);
            assert!(!st.servers[1].dead && st.servers[1].probe && st.servers[1].fail_since == 0);
            // erneuter Fehler in der Probezeit → sofort wieder ausgefallen, doppelt so lange
            st.server_failed(1, st.epoch, "Verbindung abgelehnt", false);
            st.check_dead_servers();
            assert!(st.servers[1].dead);
            assert_eq!(st.servers[1].down_ms, dead_after_ms() * 2);
            // Hauptserver lehnt Abrufe ab (Kontingent): andere Server übernehmen nach kurzer Frist
            st.servers[1].dead = false;
            st.servers[1].probe = false;
            st.server_failed(0, st.epoch, "Server lehnt den Abruf ab (502 quota)", true);
            st.servers[0].rejected_since = now_ms() - reject_down_ms() - 1;
            st.check_dead_servers();
            assert!(st.servers[0].dead, "ablehnender Server wird übersprungen");
            let logs: Vec<String> = st.logs.iter().map(|l| l.msg.clone()).collect();
            assert!(logs.iter().any(|m| m == "Server S1: weiterhin nicht nutzbar – wird für fehlende Artikel übersprungen"), "{logs:?}");
            assert!(logs.iter().any(|m| m == "Server S0: lehnt Abrufe ab – andere Server übernehmen"), "{logs:?}");
        });
    }

    /// 0.6.4: eine Serveränderung (nur Verbindungszahl) behält den Zustand desselben Servers.
    #[tokio::test]
    async fn serveraenderung_behaelt_zustand() {
        let e = two_server_engine();
        e.with(|st| {
            st.servers[0].last_body_ok = 12345;
            st.servers[1].dead = true;
            st.servers[1].dead_until = now_ms() + 60_000;
            st.cfg.servers[0].connections = 3;
        });
        e.start_workers();
        e.with(|st| {
            assert_eq!(st.servers[0].last_body_ok, 12345);
            assert!(st.servers[1].dead, "bleibt ausgefallen");
            st.cfg.servers[1].host = "127.0.0.2".into();
        });
        e.start_workers();
        e.with(|st| assert!(!st.servers[1].dead, "anderer Zugang: frischer Zustand"));
    }

    #[test]
    fn recovery_names() {
        assert!(is_recovery_name("film.vol00+01.par2"));
        assert!(is_recovery_name("film.vol003-007.par2"));
        assert!(!is_recovery_name("film.par2"));
        assert!(!is_recovery_name("film.volx+01.par2"));
    }

    #[test]
    fn obfuscation() {
        assert!(looks_obfuscated("0123456789abcdef0123.mkv"));
        assert!(looks_obfuscated("noextension"));
        assert!(!looks_obfuscated("Film.2024.mkv"));
        assert!(looks_obfuscated("datei.toolongext"));
    }

    #[test]
    fn unique_names() {
        let d = tempfile::tempdir().unwrap();
        assert_eq!(reserve_unique_name(d.path(), "a.txt").0, "a.txt");
        std::fs::write(d.path().join("a.txt"), b"x").unwrap();
        assert_eq!(reserve_unique_name(d.path(), "a.txt").0, "a (1).txt");
        // gleichzeitig vergebene Namen kollidieren nicht
        let (n1, _r1) = reserve_unique_name(d.path(), "b.rar");
        let (n2, r2) = reserve_unique_name(d.path(), "b.rar");
        assert_eq!((n1.as_str(), n2.as_str()), ("b.rar", "b (1).rar"));
        drop(r2);
        assert_eq!(reserve_unique_name(d.path(), "b.rar").0, "b (1).rar");
        std::fs::create_dir(d.path().join("x")).unwrap();
        assert_eq!(unique_dir(d.path(), "x"), d.path().join("x (1)"));
    }
}

/// Unterordner des überwachten Ordners für Markierungen zu langer Namen.
const WATCH_LONG_DIR: &str = ".neobinz-import";
/// Archivnamen: höchstens so viele Versuche und höchstens diese Nummer, danach ein Fehler.
const ARCHIVE_TRIES: u64 = 10_000;
const ARCHIVE_MAX_NUM: u64 = 99_999;
/// Größer gilt ein vorhandenes Archiv nie als „identisch“.
const ARCHIVE_SAME_MAX: u64 = 64 * 1024 * 1024;
/// Höchstlänge eines Dateinamens in Byte.
const NAME_MAX: usize = 255;

fn file_name_of(p: &Path) -> String {
    p.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default()
}

/// `.neobinz-import` anlegen bzw. prüfen: muss ein echter Ordner sein (kein Symlink, keine Datei).
fn ensure_import_dir(folder: &Path) -> std::io::Result<()> {
    let unavailable = || std::io::Error::other("Importordner nicht verfügbar");
    match folder.symlink_metadata() {
        Ok(m) if m.is_dir() => Ok(()),
        Ok(_) => Err(unavailable()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => match std::fs::create_dir(folder) {
            Ok(()) => Ok(()),
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {
                if folder.symlink_metadata().is_ok_and(|m| m.is_dir()) { Ok(()) } else { Err(unavailable()) }
            }
            Err(e) => Err(e),
        },
        Err(e) => Err(e),
    }
}

/// fsync des überwachten Ordners und ggf. `.neobinz-import` (nicht unter Windows, Fehler ignoriert).
async fn sync_watch_dirs(dir: &Path) {
    let dir = dir.to_path_buf();
    let _ = tokio::task::spawn_blocking(move || {
        nb_core::config::sync_dir(&dir);
        let long = dir.join(WATCH_LONG_DIR);
        if long.symlink_metadata().is_ok_and(|m| m.is_dir()) {
            nb_core::config::sync_dir(&long);
        }
    })
    .await;
}

/// Beim Start: gewöhnliche Dateien `*.neobinz-tmp` im überwachten Ordner löschen (keine Ordner, keine Symlinks,
/// nicht rekursiv). Gibt die Anzahl zurück.
fn remove_archive_tmp_files(dir: &Path) -> usize {
    let Ok(rd) = std::fs::read_dir(dir) else { return 0 };
    rd.flatten()
        .filter(|e| e.file_type().is_ok_and(|t| t.is_file()) && e.file_name().to_string_lossy().ends_with(".neobinz-tmp"))
        .filter(|e| std::fs::remove_file(e.path()).is_ok())
        .count()
}

/// Leeren `.neobinz-import` am Ende eines Durchgangs entfernen (nur rmdir, nie rekursiv).
fn remove_import_dir_if_empty(dir: &Path) {
    let long = dir.join(WATCH_LONG_DIR);
    if long.symlink_metadata().is_ok_and(|m| m.is_dir()) && std::fs::read_dir(&long).is_ok_and(|mut r| r.next().is_none()) {
        let _ = std::fs::remove_dir(&long);
    }
}

/// Ursprünglicher Name `x.nzb` zu einer Markierung im überwachten Ordner `dir`
/// (`x.nzb.wird-hinzugefuegt` bzw. `.neobinz-import/x.nzb`).
fn watch_orig_name(dir: &Path, p: &Path) -> Option<String> {
    let name = p.file_name()?.to_str()?;
    let parent = p.parent()?;
    let long = dir.join(WATCH_LONG_DIR);
    let orig = if parent == long {
        name
    } else if parent == dir {
        name.strip_suffix(".wird-hinzugefuegt")?
    } else {
        return None;
    };
    orig.to_lowercase().ends_with(".nzb").then(|| orig.to_string())
}

/// Zustand einer Markierung: vorhanden (Pfad, Größe, mtime), wirklich weg oder nicht abfragbar.
#[derive(Debug, PartialEq)]
enum MarkerState {
    Present(WatchImport),
    Missing,
    Unknown,
}

/// „Nicht vorhanden“ (im Unterschied zu „nicht abfragbar“, z. B. EACCES, EIO, Netzlaufwerk-Fehler).
fn is_missing(e: &std::io::Error) -> bool {
    matches!(e.kind(), std::io::ErrorKind::NotFound | std::io::ErrorKind::NotADirectory)
}

/// Nur „wirklich weg“ darf eine Quittung oder einen Nachweis entfernen: Abfrage scheitert mit „nicht gefunden“
/// (ENOENT/ENOTDIR) oder der Pfad ist keine reguläre Datei. Jeder andere Fehler heißt „nicht abfragbar“ (behalten,
/// später erneut versuchen). Ist der überwachte Ordner `dir` leer oder nicht lesbar, gilt eine fehlende Markierung
/// ebenfalls als nicht abfragbar: so sieht ein Einhängepunkt ohne eingehängtes Laufwerk aus. Geprüft wird das erst
/// nach der Markierung, damit auch ein Aushängen mitten im Durchgang zählt.
/// `.neobinz-import` als Symlink wird nie angefasst (Markierung gilt als nicht abfragbar).
fn marker_state(dir: &Path, p: &Path) -> MarkerState {
    match marker_stat(dir, p) {
        MarkerState::Missing if !dir_has_entries(dir) => MarkerState::Unknown,
        st => st,
    }
}

/// Ist der Ordner lesbar und enthält mindestens einen Eintrag?
fn dir_has_entries(dir: &Path) -> bool {
    std::fs::read_dir(dir).is_ok_and(|mut rd| matches!(rd.next(), Some(Ok(_))))
}

fn marker_stat(dir: &Path, p: &Path) -> MarkerState {
    let long = dir.join(WATCH_LONG_DIR);
    if p.parent() == Some(long.as_path()) {
        match long.symlink_metadata() {
            Ok(m) if m.is_dir() => {}
            Ok(m) if m.file_type().is_symlink() => return MarkerState::Unknown,
            Ok(_) => return MarkerState::Missing,
            Err(e) if is_missing(&e) => return MarkerState::Missing,
            Err(_) => return MarkerState::Unknown,
        }
    }
    match p.symlink_metadata() {
        Ok(m) if m.is_file() => match m.modified() {
            Ok(t) => MarkerState::Present(WatchImport {
                path: p.to_string_lossy().into_owned(),
                size: m.len(),
                mtime: mtime_ms(t),
                job_id: None,
                job_done: false,
                restored: false,
            }),
            Err(_) => MarkerState::Unknown,
        },
        Ok(_) => MarkerState::Missing,
        Err(e) if is_missing(&e) => MarkerState::Missing,
        Err(_) => MarkerState::Unknown,
    }
}

/// Was der Archivier-Durchgang mit einer Quittung tut.
#[derive(Debug, PartialEq)]
enum ReceiptStep {
    /// erledigt: Markierung wirklich weg, gehört nicht zu diesem Ordner oder eine andere Quittung übernimmt
    Done,
    /// Markierung nicht abfragbar (EACCES, EIO, Netzlaufwerk): Quittung behalten und später erneut versuchen
    Retry,
    /// verändert (z. B. Sync-Tool): nicht archivieren, aber als übernommen merken (aktuelle Werte, ursprünglicher Name)
    Changed(WatchImport, String),
    /// unverändert: archivieren (aktuelle Werte, ursprünglicher Name)
    Archive(WatchImport, String),
}

fn receipt_step(dir: &Path, r: &WatchImport, pending: &[WatchImport]) -> ReceiptStep {
    let p = Path::new(&r.path);
    let Some(orig) = watch_orig_name(dir, p) else { return ReceiptStep::Done };
    let cur = match marker_state(dir, p) {
        MarkerState::Present(cur) => cur,
        // Quittung aus dem letzten Lauf, und genau diese Datei liegt wieder als x.nzb da: nur das Umbenennen ging
        // verloren (Stromausfall). Quittung behalten, bis ein Durchgang die Datei wieder markiert (kein zweiter Import).
        MarkerState::Missing => {
            let lost = r.restored
                && dir.join(&orig).symlink_metadata().is_ok_and(|m| m.is_file())
                && watch_import_id(&dir.join(&orig)).is_some_and(|c| c.size == r.size && c.mtime == r.mtime);
            return if lost { ReceiptStep::Retry } else { ReceiptStep::Done };
        }
        MarkerState::Unknown => return ReceiptStep::Retry,
    };
    if cur.same_file(r) {
        return ReceiptStep::Archive(cur, orig);
    }
    // eine andere Quittung für genau diese Datei (Neustart nach Absturz) erledigt das Archivieren
    if pending.iter().any(|o| !std::ptr::eq(o, r) && o.same_file(&cur)) {
        return ReceiptStep::Done;
    }
    ReceiptStep::Changed(cur, orig)
}

/// Nach dem Durchgang: die bearbeiteten Quittungen (`pending`) entfernen, außer denen, die offen bleiben (`retry`).
/// `true`, wenn mindestens eine Quittung erledigt wurde (Fortschritt).
fn finish_receipts(list: &mut Vec<WatchImport>, pending: &[WatchImport], retry: &HashSet<String>) -> bool {
    let n = list.len();
    list.retain(|r| retry.contains(&r.path) || !pending.iter().any(|p| p.same_file(r) && p.job_id == r.job_id));
    list.len() != n
}

/// Enthält die Liste schon jeden Eintrag des Stapels (gleicher Pfad, gleiche Größe, gleiche mtime)?
fn has_watch_imports(old: &[WatchImport], batch: &[WatchImport]) -> bool {
    batch.iter().all(|b| old.iter().any(|o| o.same_file(b)))
}

/// Erneutes Archivieren offener Quittungen: 5 s → 10 s → 20 s → 40 s → höchstens 60 s.
const WATCH_RETRY_MS: i64 = 5_000;
const WATCH_RETRY_MAX_MS: i64 = 60_000;
/// Der Takt (5 s) darf etwas früher kommen, ohne dass ein fälliger Durchgang ausfällt.
const WATCH_RETRY_SLACK_MS: i64 = 250;

/// Nächster Abstand nach einem Durchgang, der offene Quittungen übrig ließ, ohne Fortschritt (0 = noch keiner).
fn next_watch_retry_ms(prev: i64) -> i64 {
    if prev == 0 { WATCH_RETRY_MS } else { (prev * 2).min(WATCH_RETRY_MAX_MS) }
}

/// Einmal je Start, für jeden Eintrag aus watch-imported.json: Markierung wirklich weg → Eintrag entfernen;
/// nicht abfragbar → behalten; unverändert → einmal archivieren (gelingt es, Eintrag entfernen); verändert →
/// Eintrag bleibt, nichts wird archiviert (sonst käme die Markierung beim nächsten Start erneut). Einträge, die
/// nicht zu diesem Ordner gehören, bleiben unverändert. Ergebnis: die verbleibenden Einträge und die gescheiterten
/// Ablagen (Markierung, ursprünglicher Name, Fehler). Nach dem Archivieren sind die Ordner per fsync gesichert.
fn tidy_watch_imports(dir: &Path, list: Vec<WatchImport>) -> (Vec<WatchImport>, Vec<(PathBuf, String, String)>) {
    let mut keep = Vec::new();
    let mut failed = Vec::new();
    let mut archived = false;
    for x in list {
        let p = PathBuf::from(&x.path);
        let Some(orig) = watch_orig_name(dir, &p) else {
            keep.push(x);
            continue;
        };
        match marker_state(dir, &p) {
            MarkerState::Missing => {}
            MarkerState::Present(cur) if cur.same_file(&x) => match archive_watch(&p, &dir.join(&orig), "hinzugefuegt", true) {
                Ok(_) => archived = true,
                Err(e) => {
                    keep.push(x);
                    failed.push((p, orig, e.to_string()));
                }
            },
            _ => keep.push(x),
        }
    }
    if archived {
        nb_core::config::sync_dir(dir);
        let long = dir.join(WATCH_LONG_DIR);
        if long.symlink_metadata().is_ok_and(|m| m.is_dir()) {
            nb_core::config::sync_dir(&long);
        }
    }
    (keep, failed)
}

/// Grundname der Archive zu `name` (`x.nzb`): Ist `<name>.<suffix>.99999` länger als 255 Byte, wird nur der
/// Teil vor `.nzb` gekürzt (an Zeichengrenzen), die Endung bleibt.
fn archive_base(name: &str, suffix: &str) -> String {
    let reserve = 1 + suffix.len() + 6; // ".hinzugefuegt.99999"
    if name.len() + reserve <= NAME_MAX {
        return name.to_string();
    }
    let b = name.as_bytes();
    // die letzten 4 Byte sind ASCII („.nzb“), also eine Zeichengrenze
    let (stem, ext) = if b.len() >= 4 && b[b.len() - 4..].eq_ignore_ascii_case(b".nzb") { name.split_at(name.len() - 4) } else { (name, "") };
    format!("{}{ext}", truncate_utf8(stem, NAME_MAX.saturating_sub(reserve + ext.len())))
}

/// Ist `b` schon eine Kopie von `a`: dieselbe Datei (Unix: dev + ino) oder gleiche Größe und gleiche Bytes (höchstens 64 MB)?
fn same_content(a: &Path, b: &Path) -> bool {
    let (Ok(ma), Ok(mb)) = (a.metadata(), b.symlink_metadata()) else { return false };
    if !ma.is_file() || !mb.is_file() {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if ma.dev() == mb.dev() && ma.ino() == mb.ino() && ma.ino() != 0 {
            return true;
        }
    }
    if ma.len() != mb.len() || ma.len() > ARCHIVE_SAME_MAX {
        return false;
    }
    matches!((std::fs::read(a), std::fs::read(b)), (Ok(x), Ok(y)) if x == y)
}

/// Archiviert die Markierung `source` als `<orig>.<suffix>`, sonst `.1`, `.2` … ohne je ein vorhandenes Archiv
/// zu überschreiben. Liest den Ordner einmal und beginnt bei der kleinsten freien Nummer; höchstens 10 000
/// Versuche und Nummer ≤ 99 999. `recover` (Markierung aus einem früheren Lauf): ein schon vorhandenes,
/// identisches Archiv (Absturz zwischen Link und Löschen) zählt als erledigt, dann wird nur die Quelle gelöscht.
/// Ohne `recover` bekommt jede Übernahme ihr eigenes Archiv, auch bei gleichem Inhalt.
fn archive_watch(source: &Path, orig: &Path, suffix: &str, recover: bool) -> std::io::Result<PathBuf> {
    archive_watch_with(source, orig, suffix, recover, &|a, b| std::fs::hard_link(a, b))
}

type LinkFn = dyn Fn(&Path, &Path) -> std::io::Result<()>;

fn archive_watch_with(source: &Path, orig: &Path, suffix: &str, recover: bool, link: &LinkFn) -> std::io::Result<PathBuf> {
    let dir = orig.parent().unwrap_or(Path::new("."));
    let prefix = format!("{}.{suffix}", archive_base(&file_name_of(orig), suffix));
    let name_for = |n: u64| if n == 0 { prefix.clone() } else { format!("{prefix}.{n}") };
    let names: HashSet<String> = std::fs::read_dir(dir)
        .map(|rd| rd.flatten().map(|e| e.file_name().to_string_lossy().into_owned()).collect())
        .unwrap_or_default();
    let done = |t: &Path| -> std::io::Result<Option<PathBuf>> {
        if recover && same_content(source, t) {
            std::fs::remove_file(source)?;
            return Ok(Some(t.to_path_buf()));
        }
        Ok(None)
    };
    let mut n = 0u64;
    while n <= ARCHIVE_MAX_NUM && names.contains(&name_for(n)) {
        if let Some(t) = done(&dir.join(name_for(n)))? {
            return Ok(t);
        }
        n += 1;
    }
    let mut tries = 0u64;
    while tries < ARCHIVE_TRIES && n <= ARCHIVE_MAX_NUM {
        let nm = name_for(n);
        let target = dir.join(&nm);
        if !names.contains(&nm) && place_exclusive(source, &target, link)? {
            std::fs::remove_file(source)?;
            return Ok(target);
        }
        if let Some(t) = done(&target)? {
            return Ok(t);
        }
        tries += 1;
        n += 1;
    }
    Err(std::io::Error::new(std::io::ErrorKind::AlreadyExists, "Alle Ausweichnamen belegt"))
}

/// Legt `target` als Kopie von `source` an, ohne zu überschreiben. `false`: Name schon belegt.
/// Erst Hardlink; geht das nicht, über `<ziel>.neobinz-tmp` (mit fsync) und von dort per Hardlink bzw.
/// „existiert nicht“ + rename an den Zielnamen. Die tmp-Datei bleibt nie liegen.
fn place_exclusive(source: &Path, target: &Path, link: &LinkFn) -> std::io::Result<bool> {
    let exists = |p: &Path| match p.symlink_metadata() {
        Ok(_) => Ok(true),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(e) => Err(e),
    };
    if link(source, target).is_ok() {
        return Ok(true);
    }
    if exists(target)? {
        return Ok(false);
    }
    let dir = target.parent().unwrap_or(Path::new("."));
    let tn = format!("{}.neobinz-tmp", file_name_of(target));
    // passt `<ziel>.neobinz-tmp` nicht in 255 Byte: versteckter Zufallsname im selben Ordner
    let tmp = dir.join(if tn.len() <= NAME_MAX { tn } else { format!(".{}.neobinz-tmp", new_id()) });
    let res = (|| -> std::io::Result<bool> {
        {
            let mut input = std::fs::File::open(source)?;
            let mut out = std::fs::File::create(&tmp)?;
            std::io::copy(&mut input, &mut out)?;
            out.sync_all()?;
        }
        if link(&tmp, target).is_ok() {
            return Ok(true);
        }
        if exists(target)? {
            return Ok(false);
        }
        std::fs::rename(&tmp, target)?;
        Ok(true)
    })();
    let _ = std::fs::remove_file(&tmp);
    res
}

/// [`archive_watch`] ohne den Async-Thread zu blockieren.
async fn archive_watch_async(source: &Path, orig: &Path, suffix: &'static str, recover: bool) -> std::io::Result<PathBuf> {
    let (s, o) = (source.to_path_buf(), orig.to_path_buf());
    tokio::task::spawn_blocking(move || archive_watch(&s, &o, suffix, recover)).await.map_err(std::io::Error::other)?
}

/// Quittung in queue.json (`watchPending`: Pfad, Größe, mtime, jobId) bzw. Eintrag in `watch-imported.json`
/// (ohne jobId): Pfad, Größe und mtime (ms, abgerundet) einer Markierung.
#[derive(Debug, Clone, PartialEq, serde::Serialize, serde::Deserialize)]
struct WatchImport {
    path: String,
    size: u64,
    mtime: i64,
    #[serde(rename = "jobId", default, skip_serializing_if = "Option::is_none")]
    job_id: Option<String>,
    /// Auftrag hat die Warteschlange schon verlassen (fertig, fehlgeschlagen, gelöscht); nur geschrieben, wenn wahr
    #[serde(rename = "jobDone", default, skip_serializing_if = "std::ops::Not::not")]
    job_done: bool,
    /// beim Start aus queue.json geladen (Archivieren mit Identitätsprüfung)
    #[serde(skip)]
    restored: bool,
}

impl WatchImport {
    /// Quittung aus queue.json: `path` Text, `size`/`mtime` Zahlen, `jobId` wahlweise.
    fn from_receipt(v: &Value) -> Option<WatchImport> {
        Some(WatchImport {
            path: v.get("path")?.as_str()?.to_string(),
            size: v.get("size")?.as_u64()?,
            mtime: v.get("mtime")?.as_i64()?,
            job_id: v.get("jobId").and_then(Value::as_str).map(str::to_string),
            job_done: v.get("jobDone").and_then(Value::as_bool).unwrap_or(false),
            restored: false,
        })
    }

    /// gleiche Datei: gleicher Pfad, gleiche Größe, gleiche mtime
    fn same_file(&self, o: &WatchImport) -> bool {
        self.path == o.path && self.size == o.size && self.mtime == o.mtime
    }
}

fn watch_imports_path() -> PathBuf {
    data_dir().join("watch-imported.json")
}

/// mtime in ganzen Millisekunden, abgerundet aus Nanosekunden (wie Node: `Number(mtimeNs / 1_000_000n)`).
fn mtime_ms(t: std::time::SystemTime) -> i64 {
    t.duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as i64).unwrap_or(0)
}

/// Pfad, Größe und mtime einer Markierung, ohne Symlinks zu folgen.
fn watch_import_id(p: &Path) -> Option<WatchImport> {
    let m = std::fs::symlink_metadata(p).ok()?;
    let mtime = mtime_ms(m.modified().ok()?);
    Some(WatchImport { path: p.to_string_lossy().into_owned(), size: m.len(), mtime, job_id: None, job_done: false, restored: false })
}

/// Einträge aus watch-imported.json; ungültige Einträge fallen einzeln heraus (wie in Node).
fn load_watch_imports() -> Vec<WatchImport> {
    parse_watch_imports(nb_core::config::read_json(&watch_imports_path()))
}

fn parse_watch_imports(v: Option<Value>) -> Vec<WatchImport> {
    let Some(Value::Array(a)) = v else { return vec![] };
    a.iter()
        .filter_map(WatchImport::from_receipt)
        .map(|mut x| {
            x.job_id = None;
            x.job_done = false;
            x
        })
        .collect()
}

// Alle offenen Markierungen behalten. Eine feste Obergrenze würde noch benötigte
// Nachweise bei großen Importen verdrängen. Pro Durchgang nur einmal schreiben.
fn remember_watch_imports(batch: Vec<WatchImport>) -> std::io::Result<()> {
    let old = load_watch_imports();
    // nur schreiben, wenn sich der Inhalt ändert
    if has_watch_imports(&old, &batch) {
        return Ok(());
    }
    write_json_atomic(&watch_imports_path(), &merge_watch_imports(old, batch))
}

/// Eintrag entfernen, nachdem die Markierung doch noch archiviert wurde.
fn forget_watch_import(id: &WatchImport) {
    let mut list = load_watch_imports();
    let n = list.len();
    list.retain(|x| !x.same_file(id));
    if list.len() != n {
        let _ = write_json_atomic(&watch_imports_path(), &list);
    }
}

/// Alle Einträge zu einem Pfad entfernen (die Markierung gibt es nicht mehr, eine neue Datei bekommt den Namen).
fn forget_watch_import_path(path: &str) {
    let mut list = load_watch_imports();
    let n = list.len();
    list.retain(|x| x.path != path);
    if list.len() != n {
        let _ = write_json_atomic(&watch_imports_path(), &list);
    }
}

fn merge_watch_imports(mut list: Vec<WatchImport>, batch: Vec<WatchImport>) -> Vec<WatchImport> {
    let paths: HashSet<_> = batch.iter().map(|r| r.path.as_str()).collect();
    list.retain(|r| !paths.contains(r.path.as_str()));
    list.extend(batch);
    list
}

#[cfg(test)]
mod watch_import_tests {
    use super::*;
    #[test]
    fn offene_markierungen_bleiben_auch_ueber_200_erhalten() {
        let marker = |i| WatchImport { path: format!("/w/{i}.nzb.wird-hinzugefuegt"), size: i, mtime: 1, job_id: None, job_done: false, restored: false };
        let list = merge_watch_imports((0..200).map(marker).collect(), (200..205).map(marker).collect());
        assert_eq!(list.len(), 205);
        assert_eq!(list[0].size, 0);
        let list = merge_watch_imports(list, vec![WatchImport { size: 7, ..marker(100) }]);
        assert_eq!(list.len(), 205);
        assert_eq!(list[204].size, 7);
    }
}

/// Entfernt eine Endung „.nzb“ (beliebige Schreibweise). Byteweise verglichen, damit Namen wie
/// „Söhne“ nicht mitten in einem Umlaut geschnitten werden.
pub fn strip_nzb_ext(name: &str) -> &str {
    let b = name.as_bytes();
    if b.len() >= 4 && b[b.len() - 4..].eq_ignore_ascii_case(b".nzb") { &name[..name.len() - 4] } else { name }
}

#[cfg(test)]
mod nzb_ext_tests {
    use super::strip_nzb_ext;
    #[test]
    fn umlaute_und_endung() {
        assert_eq!(strip_nzb_ext("Söhne"), "Söhne");
        assert_eq!(strip_nzb_ext("Kälte"), "Kälte");
        assert_eq!(strip_nzb_ext("Größe.NZB"), "Größe");
        assert_eq!(strip_nzb_ext("ö"), "ö");
        assert_eq!(strip_nzb_ext(".nzb"), "");
    }
}

/// „Name.0e6bbc614b66“ → „Name“ (Endung eines NeoBinz-Auftragsordners: Punkt + 12 Hex-Zeichen).
fn strip_job_suffix(name: &str) -> &str {
    match name.rfind('.') {
        Some(i) if name.len() - i == 13 && name[i + 1..].bytes().all(|b| b.is_ascii_hexdigit()) => &name[..i],
        _ => name,
    }
}

/// Ist `d` ein NeoBinz-Auftragsordner „<X>.<12 Hex>“ mit demselben X wie `job_dir`?
fn is_same_job_dir(d: &Path, job_dir: &Path) -> bool {
    let name = |p: &Path| p.file_name().map(|n| n.to_string_lossy().to_lowercase()).unwrap_or_default();
    let (a, b) = (name(d), name(job_dir));
    strip_job_suffix(&a).len() < a.len() && strip_job_suffix(&a) == strip_job_suffix(&b)
}

/// Löscht die Dateien in `d`, wenn dort nur noch par2-Dateien und `.neobinz-part`-Reste liegen, und gibt ihre
/// Anzahl zurück. Liegt irgendetwas anderes darin (auch ein Ordner oder Link), bleibt alles unverändert.
fn remove_par2_leftovers(d: &Path) -> usize {
    let Ok(entries) = std::fs::read_dir(d).and_then(|rd| rd.collect::<std::io::Result<Vec<_>>>()) else { return 0 };
    let leftover = |e: &std::fs::DirEntry| {
        let n = e.file_name().to_string_lossy().to_lowercase();
        e.file_type().is_ok_and(|t| t.is_file()) && (n.ends_with(".neobinz-part") || n.ends_with(".par2") || compat::is_par2_file(&e.path()))
    };
    if !entries.iter().all(leftover) {
        return 0;
    }
    entries.iter().filter(|e| std::fs::remove_file(e.path()).is_ok()).count()
}

/// Kommt ein Ordner (Name klein geschrieben) als früherer Versuch des Jobs `lname` in Frage?
/// NeoBinz-Ordner „<X>.<12 Hex>“ nur, wenn X genau der Jobname (bzw. sein gekürzter Ordnername `lbase`)
/// ist – sonst gehört er zu einem anderen Auftrag. Fremde Ordner (z. B. Alt.Binz): „Jobname“ oder „Jobname.…“.
fn is_adopt_candidate(n: &str, lname: &str, lbase: &str) -> bool {
    let stem = strip_job_suffix(n);
    if stem.len() < n.len() {
        stem == lname || stem == lbase
    } else {
        n == lname || (n.len() > lname.len() && n.starts_with(lname) && n.as_bytes()[lname.len()] == b'.')
    }
}

#[cfg(test)]
mod job_suffix_tests {
    #[test]
    fn par2_reste_frueherer_versuche() {
        use super::{is_same_job_dir as same, remove_par2_leftovers as clean};
        use std::path::Path;
        let job = Path::new("/inc/Film.aaaaaaaaaaaa");
        assert!(same(Path::new("/inc/film.0123456789ab"), job));
        assert!(!same(Path::new("/inc/Film"), job), "fremder Ordner");
        assert!(!same(Path::new("/inc/Film.2023.0123456789ab"), job), "anderer Auftrag");
        let t = tempfile::tempdir().unwrap();
        let d = t.path();
        std::fs::write(d.join("a.PAR2"), "x").unwrap();
        std::fs::write(d.join("0000.neobinz-part"), "x").unwrap();
        std::fs::write(d.join("film.mkv"), "x").unwrap();
        assert_eq!(clean(d), 0);
        assert_eq!(std::fs::read_dir(d).unwrap().count(), 3, "andere Datei → nichts gelöscht");
        std::fs::remove_file(d.join("film.mkv")).unwrap();
        std::fs::create_dir(d.join("sub")).unwrap();
        assert_eq!(clean(d), 0, "Unterordner → nichts gelöscht");
        std::fs::remove_dir(d.join("sub")).unwrap();
        assert_eq!(clean(d), 2);
        assert_eq!(std::fs::read_dir(d).unwrap().count(), 0);
    }

    #[test]
    fn adopt_kandidaten() {
        use super::is_adopt_candidate as c;
        assert!(c("film", "film", "film"));
        assert!(c("film.0123456789ab", "film", "film"));
        assert!(c("film.sammlung", "film", "film"), "fremder Ordner „Film.…“ – Dateien nur per MD5 übernommen");
        assert!(!c("film.2023.german.0123456789ab", "film", "film"), "anderer NeoBinz-Auftrag");
        assert!(!c("filmabend", "film", "film"));
        assert!(!c("anderer.0123456789ab", "film", "film"));
        let long = "ö".repeat(130);
        let base = super::job_dir_base(&long).to_string();
        assert!(c(&format!("{base}.0123456789ab"), &long, &base), "gekürzter Ordnername");
    }

    #[test]
    fn wartezeiten() {
        // ohne NEOBINZ_TEST_FAST
        if super::test_fast() {
            return;
        }
        let mut b = 0;
        let mut seen = vec![];
        for _ in 0..9 {
            b = super::next_server_backoff(b);
            seen.push(b / 1000);
        }
        assert_eq!(seen, [5, 10, 20, 40, 80, 160, 300, 300, 300]);
        let d: Vec<u64> = (1..=5).map(|i| super::complete_retry_delay(i).as_secs()).collect();
        assert_eq!(d, [2, 4, 8, 16, 32]);
    }

    #[test]
    fn job_ordner_kuerzen() {
        let n = "Ö".repeat(130);
        let b = super::job_dir_base(&n);
        assert_eq!(b.len(), 200);
        assert_eq!(b, "Ö".repeat(100));
        assert_eq!(super::job_dir_base("kurz"), "kurz");
        let mixed = format!("a{}", "€".repeat(80)); // 1 + 240 Byte → 1 + 66×3 = 199
        assert_eq!(super::job_dir_base(&mixed).len(), 199);
    }

    #[test]
    fn suffix() {
        assert_eq!(super::strip_job_suffix("Train Sim.0e6bbc614b66"), "Train Sim");
        assert_eq!(super::strip_job_suffix("Movie.2020.Remastered"), "Movie.2020.Remastered");
        assert_eq!(super::strip_job_suffix("Größe.0e6bbc614b6z"), "Größe.0e6bbc614b6z");
    }
}

#[cfg(test)]
mod archive_watch_tests {
    use super::*;

    fn names(d: &Path) -> Vec<String> {
        let mut v: Vec<String> = std::fs::read_dir(d).unwrap().flatten().map(|e| e.file_name().to_string_lossy().into_owned()).collect();
        v.sort();
        v
    }

    #[test]
    fn ohne_grenze_von_zehn_und_nie_ueberschreiben() {
        let d = tempfile::tempdir().unwrap();
        let orig = d.path().join("latest.nzb");
        std::fs::write(d.path().join("latest.nzb.hinzugefuegt"), "alt").unwrap();
        for i in 1..=11 {
            std::fs::create_dir(d.path().join(format!("latest.nzb.hinzugefuegt.{i}"))).unwrap();
        }
        let m = d.path().join("latest.nzb.wird-hinzugefuegt");
        std::fs::write(&m, "neu").unwrap();
        let t = archive_watch(&m, &orig, "hinzugefuegt", false).unwrap();
        assert_eq!(file_name_of(&t), "latest.nzb.hinzugefuegt.12");
        assert_eq!(std::fs::read_to_string(&t).unwrap(), "neu");
        assert_eq!(std::fs::read_to_string(d.path().join("latest.nzb.hinzugefuegt")).unwrap(), "alt");
        assert!(!m.exists());
        // Lücke: kleinste freie Nummer
        std::fs::remove_dir(d.path().join("latest.nzb.hinzugefuegt.3")).unwrap();
        std::fs::write(&m, "neu2").unwrap();
        assert_eq!(file_name_of(&archive_watch(&m, &orig, "hinzugefuegt", false).unwrap()), "latest.nzb.hinzugefuegt.3");
        // .fehler genauso
        std::fs::write(&m, "x").unwrap();
        assert_eq!(file_name_of(&archive_watch(&m, &orig, "fehler", false).unwrap()), "latest.nzb.fehler");
        std::fs::write(&m, "y").unwrap();
        assert_eq!(file_name_of(&archive_watch(&m, &orig, "fehler", false).unwrap()), "latest.nzb.fehler.1");
    }

    #[test]
    fn dreizehn_mal_gleicher_inhalt_dreizehn_archive() {
        let d = tempfile::tempdir().unwrap();
        let orig = d.path().join("latest.nzb");
        let m = d.path().join("latest.nzb.wird-hinzugefuegt");
        for _ in 0..13 {
            std::fs::write(&m, "gleich").unwrap();
            archive_watch(&m, &orig, "hinzugefuegt", false).unwrap();
        }
        let n = names(d.path());
        assert_eq!(n.len(), 13, "{n:?}");
        assert!(n.contains(&"latest.nzb.hinzugefuegt.12".to_string()));
    }

    #[test]
    fn identisches_archiv_nach_absturz_kein_punkt_eins() {
        let d = tempfile::tempdir().unwrap();
        let orig = d.path().join("x.nzb");
        let m = d.path().join("x.nzb.wird-hinzugefuegt");
        std::fs::write(d.path().join("x.nzb.hinzugefuegt"), "inhalt").unwrap();
        std::fs::write(&m, "inhalt").unwrap();
        assert_eq!(file_name_of(&archive_watch(&m, &orig, "hinzugefuegt", true).unwrap()), "x.nzb.hinzugefuegt");
        assert_eq!(names(d.path()), ["x.nzb.hinzugefuegt"]);
        // anderer Inhalt: neues Archiv
        std::fs::write(&m, "anders").unwrap();
        assert_eq!(file_name_of(&archive_watch(&m, &orig, "hinzugefuegt", true).unwrap()), "x.nzb.hinzugefuegt.1");
        // dieselbe Datei (Hardlink) zählt auch
        std::fs::hard_link(d.path().join("x.nzb.hinzugefuegt.1"), &m).unwrap();
        assert_eq!(file_name_of(&archive_watch(&m, &orig, "hinzugefuegt", true).unwrap()), "x.nzb.hinzugefuegt.1");
        assert_eq!(names(d.path()), ["x.nzb.hinzugefuegt", "x.nzb.hinzugefuegt.1"]);
        // neue Übernahme (ohne recover) mit gleichem Inhalt: eigenes Archiv
        std::fs::write(&m, "inhalt").unwrap();
        assert_eq!(file_name_of(&archive_watch(&m, &orig, "hinzugefuegt", false).unwrap()), "x.nzb.hinzugefuegt.2");
    }

    #[test]
    fn lange_namen_behalten_die_endung() {
        let d = tempfile::tempdir().unwrap();
        // 250 Byte, Mehrbyte: 82 × „€“ (246 Byte) + „.nzb“
        let name = format!("{}.nzb", "€".repeat(82));
        assert_eq!(name.len(), 250);
        let base = archive_base(&name, "hinzugefuegt");
        assert!(base.ends_with(".nzb") && base.len() + ".hinzugefuegt.99999".len() <= 255, "{}", base.len());
        let m1 = d.path().join("a");
        let m2 = d.path().join("b");
        std::fs::write(&m1, "1").unwrap();
        std::fs::write(&m2, "2").unwrap();
        let t1 = archive_watch(&m1, &d.path().join(&name), "hinzugefuegt", false).unwrap();
        // gleicher Anfang, anderes Ende
        let name2 = format!("{}x.nzb", "€".repeat(82));
        let t2 = archive_watch(&m2, &d.path().join(&name2), "hinzugefuegt", false).unwrap();
        for t in [&t1, &t2] {
            let n = file_name_of(t);
            assert!(n.len() <= 255, "{}", n.len());
            assert!(n.contains(".nzb.hinzugefuegt"), "{n}");
        }
        assert!(file_name_of(&t1).ends_with(".nzb.hinzugefuegt"));
        assert_ne!(t1, t2);
        // 4-Byte-Zeichen an der Schnittstelle: nie mitten im Zeichen
        let emoji = format!("{}ab.nzb", "😀".repeat(59));
        let b = archive_base(&emoji, "hinzugefuegt");
        assert!(b.ends_with(".nzb") && b.len() <= 255 - 19);
        // kurze Namen bleiben
        assert_eq!(archive_base("x.NZB", "fehler"), "x.NZB");
    }

    #[test]
    fn kopie_ohne_hardlinks_ohne_reste() {
        let d = tempfile::tempdir().unwrap();
        let orig = d.path().join("k.nzb");
        let m = d.path().join("k.nzb.wird-hinzugefuegt");
        let no_link: &LinkFn = &|_, _| Err(std::io::Error::other("keine Hardlinks"));
        std::fs::write(d.path().join("k.nzb.hinzugefuegt"), "alt").unwrap();
        std::fs::write(&m, "neu").unwrap();
        let t = archive_watch_with(&m, &orig, "hinzugefuegt", false, no_link).unwrap();
        assert_eq!(file_name_of(&t), "k.nzb.hinzugefuegt.1");
        assert_eq!(std::fs::read_to_string(&t).unwrap(), "neu");
        assert_eq!(std::fs::read_to_string(d.path().join("k.nzb.hinzugefuegt")).unwrap(), "alt");
        assert_eq!(names(d.path()), ["k.nzb.hinzugefuegt", "k.nzb.hinzugefuegt.1"]);
        // Fehler beim Kopieren (Quelle fehlt): keine tmp-Datei
        let gone = d.path().join("fehlt.nzb.wird-hinzugefuegt");
        assert!(archive_watch_with(&gone, &orig, "hinzugefuegt", false, no_link).is_err());
        assert_eq!(names(d.path()), ["k.nzb.hinzugefuegt", "k.nzb.hinzugefuegt.1"]);
    }

    #[test]
    fn mtime_ms_abgerundet_aus_ns() {
        // fester ns-Wert mit ungeraden Nanosekunden; Node: Number(1700000000123999999n / 1000000n) = 1700000000123
        let t = std::time::UNIX_EPOCH + Duration::new(1_700_000_000, 123_999_999);
        assert_eq!(mtime_ms(t), 1_700_000_000_123);
        let d = tempfile::tempdir().unwrap();
        let p = d.path().join("m.nzb");
        std::fs::write(&p, "x").unwrap();
        std::fs::File::options().write(true).open(&p).unwrap().set_modified(t).unwrap();
        assert_eq!(watch_import_id(&p).unwrap().mtime, 1_700_000_000_123);
    }

    #[test]
    fn quittung_mit_job_id() {
        let r = WatchImport { path: "/w/a.nzb.wird-hinzugefuegt".into(), size: 3, mtime: 4, job_id: Some("0123456789ab".into()), job_done: false, restored: true };
        let v = serde_json::to_value(&r).unwrap();
        assert_eq!(v, json!({ "path": "/w/a.nzb.wird-hinzugefuegt", "size": 3, "mtime": 4, "jobId": "0123456789ab" }));
        // alte Quittung (0.6.2) ohne jobId
        assert_eq!(serde_json::to_string(&r).unwrap(), r#"{"path":"/w/a.nzb.wird-hinzugefuegt","size":3,"mtime":4,"jobId":"0123456789ab"}"#);
        let old = WatchImport::from_receipt(&json!({ "path": "/w/a", "size": 3, "mtime": 4 })).unwrap();
        assert_eq!(old.job_id, None);
        assert!(old.same_file(&WatchImport { path: "/w/a".into(), size: 3, mtime: 4, job_id: Some("x".into()), job_done: false, restored: false }));
        // ungültige Einträge fallen einzeln heraus
        assert!(WatchImport::from_receipt(&json!({ "path": "/w/a", "size": "3", "mtime": 4 })).is_none());
        assert!(WatchImport::from_receipt(&json!({ "size": 3, "mtime": 4 })).is_none());
        assert!(!serde_json::to_string(&old).unwrap().contains("jobId"));
    }

    #[test]
    fn importordner_datei_oder_symlink_abgelehnt_leer_entfernt() {
        let d = tempfile::tempdir().unwrap();
        let f = d.path().join(WATCH_LONG_DIR);
        std::fs::write(&f, "x").unwrap();
        assert_eq!(ensure_import_dir(&f).unwrap_err().to_string(), "Importordner nicht verfügbar");
        remove_import_dir_if_empty(d.path());
        assert!(f.exists(), "Datei bleibt");
        std::fs::remove_file(&f).unwrap();
        ensure_import_dir(&f).unwrap();
        assert!(f.is_dir());
        std::fs::write(f.join("a.nzb"), "x").unwrap();
        remove_import_dir_if_empty(d.path());
        assert!(f.exists(), "nicht leer");
        std::fs::remove_file(f.join("a.nzb")).unwrap();
        remove_import_dir_if_empty(d.path());
        assert!(!f.exists());
        #[cfg(unix)]
        {
            let target = d.path().join("ziel");
            std::fs::create_dir(&target).unwrap();
            std::os::unix::fs::symlink(&target, &f).unwrap();
            assert!(ensure_import_dir(&f).is_err());
            remove_import_dir_if_empty(d.path());
            assert!(f.symlink_metadata().is_ok() && target.exists());
        }
    }

    #[test]
    fn quittung_job_done_nur_wenn_wahr() {
        let mut r = WatchImport { path: "/w/a".into(), size: 3, mtime: 4, job_id: Some("0123456789ab".into()), job_done: false, restored: false };
        assert_eq!(serde_json::to_string(&r).unwrap(), r#"{"path":"/w/a","size":3,"mtime":4,"jobId":"0123456789ab"}"#);
        r.job_done = true;
        assert_eq!(serde_json::to_string(&r).unwrap(), r#"{"path":"/w/a","size":3,"mtime":4,"jobId":"0123456789ab","jobDone":true}"#);
        let back = WatchImport::from_receipt(&serde_json::to_value(&r).unwrap()).unwrap();
        assert!(back.job_done);
    }

    #[test]
    fn queue_json_feldreihenfolge_wie_node() {
        let r = WatchImport { path: "/w/a".into(), size: 3, mtime: 4, job_id: Some("0123456789ab".into()), job_done: true, restored: true };
        let q = QueueFile { version: 1, paused: false, server_ids: vec![], jobs: vec![], watch_pending: vec![r] };
        let text = serde_json::to_string(&q).unwrap();
        assert_eq!(
            text,
            r#"{"version":1,"paused":false,"serverIds":[],"jobs":[],"watchPending":[{"path":"/w/a","size":3,"mtime":4,"jobId":"0123456789ab","jobDone":true}]}"#
        );
    }

    #[test]
    fn watch_imported_je_eintrag_gefiltert() {
        let v = json!([
            { "path": "/w/a.nzb.wird-hinzugefuegt", "size": 1, "mtime": 2 },
            { "path": "/w/b", "size": "kaputt", "mtime": 2 },
            null,
            { "path": "/w/c.nzb.wird-hinzugefuegt", "size": 3, "mtime": 4, "jobId": "x", "jobDone": true },
        ]);
        let l = parse_watch_imports(Some(v));
        assert_eq!(l.iter().map(|x| x.path.as_str()).collect::<Vec<_>>(), ["/w/a.nzb.wird-hinzugefuegt", "/w/c.nzb.wird-hinzugefuegt"]);
        assert!(l.iter().all(|x| x.job_id.is_none() && !x.job_done));
        assert!(parse_watch_imports(Some(json!({ "a": 1 }))).is_empty());
        assert!(parse_watch_imports(None).is_empty());
    }

    #[test]
    fn tmp_reste_im_ueberwachten_ordner() {
        let d = tempfile::tempdir().unwrap();
        for n in ["x.nzb.hinzugefuegt.neobinz-tmp", ".0123456789ab.neobinz-tmp", "y.nzb", "z.nzb.hinzugefuegt"] {
            std::fs::write(d.path().join(n), "x").unwrap();
        }
        std::fs::create_dir(d.path().join("ordner.neobinz-tmp")).unwrap();
        std::fs::create_dir(d.path().join("sub")).unwrap();
        std::fs::write(d.path().join("sub").join("tief.neobinz-tmp"), "x").unwrap();
        #[cfg(unix)]
        std::os::unix::fs::symlink(d.path().join("y.nzb"), d.path().join("link.neobinz-tmp")).unwrap();
        assert_eq!(remove_archive_tmp_files(d.path()), 2);
        let mut want = vec!["ordner.neobinz-tmp", "sub", "y.nzb", "z.nzb.hinzugefuegt"];
        if cfg!(unix) {
            want.insert(0, "link.neobinz-tmp");
        }
        assert_eq!(names(d.path()), want);
        assert!(d.path().join("sub").join("tief.neobinz-tmp").exists());
    }

    #[test]
    fn urspruenglicher_name_zur_markierung() {
        let dir = Path::new("/w");
        assert_eq!(watch_orig_name(dir, Path::new("/w/a.nzb.wird-hinzugefuegt")).as_deref(), Some("a.nzb"));
        assert_eq!(watch_orig_name(dir, Path::new("/w/a.txt.wird-hinzugefuegt")), None);
        assert_eq!(watch_orig_name(dir, Path::new("/anders/a.nzb.wird-hinzugefuegt")), None);
    }
}

#[cfg(test)]
mod watch_073_tests {
    use super::*;

    const SUFFIX: &str = ".wird-hinzugefuegt";

    fn names(d: &Path) -> Vec<String> {
        let mut v: Vec<String> = std::fs::read_dir(d).unwrap().flatten().map(|e| e.file_name().to_string_lossy().into_owned()).collect();
        v.sort();
        v
    }

    /// Markierung `<name>.wird-hinzugefuegt` anlegen; Ergebnis: ihr Eintrag (Pfad, Größe, mtime).
    fn marker(dir: &Path, name: &str, content: &str) -> WatchImport {
        let p = dir.join(format!("{name}{SUFFIX}"));
        std::fs::write(&p, content).unwrap();
        watch_import_id(&p).unwrap()
    }

    #[cfg(unix)]
    fn chmod(p: &Path, mode: u32) {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(p, std::fs::Permissions::from_mode(mode)).unwrap();
    }

    /// chmod wirkt nicht als root: dort lassen sich „nicht abfragbare“ Pfade so nicht herstellen.
    #[cfg(unix)]
    fn chmod_works(dir: &Path) -> bool {
        let probe = dir.join("probe");
        std::fs::create_dir(&probe).unwrap();
        std::fs::write(probe.join("x"), "x").unwrap();
        chmod(&probe, 0o444);
        let blocked = probe.join("x").symlink_metadata().is_err();
        chmod(&probe, 0o755);
        std::fs::remove_dir_all(&probe).unwrap();
        blocked
    }

    #[test]
    fn abstand_waechst_bis_60_s() {
        let mut ms = 0;
        let mut seen = vec![];
        for _ in 0..7 {
            ms = next_watch_retry_ms(ms);
            seen.push(ms);
        }
        assert_eq!(seen, [5_000, 10_000, 20_000, 40_000, 60_000, 60_000, 60_000]);
    }

    #[test]
    fn markierung_vorhanden_oder_wirklich_weg() {
        let d = tempfile::tempdir().unwrap();
        let dir = d.path();
        let m = marker(dir, "a.nzb", "inhalt");
        assert_eq!(marker_state(dir, Path::new(&m.path)), MarkerState::Present(m.clone()));
        // ENOENT
        assert_eq!(marker_state(dir, &dir.join("fehlt.nzb.wird-hinzugefuegt")), MarkerState::Missing);
        // keine reguläre Datei
        std::fs::create_dir(dir.join("ordner.nzb.wird-hinzugefuegt")).unwrap();
        assert_eq!(marker_state(dir, &dir.join("ordner.nzb.wird-hinzugefuegt")), MarkerState::Missing);
        // ENOTDIR: ein Teil des Pfads ist eine Datei
        assert_eq!(marker_state(dir, &Path::new(&m.path).join("x.nzb")), MarkerState::Missing);
        // .neobinz-import fehlt bzw. ist eine Datei: die Markierung darin ist wirklich weg
        let long = dir.join(WATCH_LONG_DIR);
        assert_eq!(marker_state(dir, &long.join("x.nzb")), MarkerState::Missing);
        std::fs::write(&long, "datei").unwrap();
        assert_eq!(marker_state(dir, &long.join("x.nzb")), MarkerState::Missing);
        std::fs::remove_file(&long).unwrap();
        std::fs::create_dir(&long).unwrap();
        std::fs::write(long.join("x.nzb"), "lang").unwrap();
        assert!(matches!(marker_state(dir, &long.join("x.nzb")), MarkerState::Present(ref x) if x.size == 4));
        std::fs::remove_file(long.join("x.nzb")).unwrap();
        assert_eq!(marker_state(dir, &long.join("x.nzb")), MarkerState::Missing);
    }

    #[cfg(unix)]
    #[test]
    fn neobinz_import_als_symlink_gilt_als_nicht_abfragbar() {
        let d = tempfile::tempdir().unwrap();
        let dir = d.path();
        std::fs::create_dir(dir.join("echt")).unwrap();
        std::fs::write(dir.join("echt").join("x.nzb"), "lang").unwrap();
        std::os::unix::fs::symlink(dir.join("echt"), dir.join(WATCH_LONG_DIR)).unwrap();
        assert_eq!(marker_state(dir, &dir.join(WATCH_LONG_DIR).join("x.nzb")), MarkerState::Unknown);
    }

    #[cfg(unix)]
    #[test]
    fn markierung_nicht_abfragbar_quittung_bleibt() {
        let d = tempfile::tempdir().unwrap();
        if !chmod_works(d.path()) {
            return;
        }
        let dir = d.path().join("watch");
        std::fs::create_dir(&dir).unwrap();
        let mut a = marker(&dir, "a.nzb", "eins");
        a.job_id = Some("0123456789ab".into());
        let mut b = marker(&dir, "b.nzb", "zwei");
        b.job_id = Some("0123456789ac".into());
        let pending = vec![a.clone(), b.clone()];
        // lesbar, aber nicht betretbar: die Abfrage scheitert mit EACCES – das ist nicht „weg“
        chmod(&dir, 0o444);
        let state = marker_state(&dir, Path::new(&a.path));
        let steps: Vec<ReceiptStep> = pending.iter().map(|r| receipt_step(&dir, r, &pending)).collect();
        chmod(&dir, 0o755);
        assert_eq!(state, MarkerState::Unknown);
        assert_eq!(steps, [ReceiptStep::Retry, ReceiptStep::Retry]);
        // die Quittungen bleiben in der Liste, kein Fortschritt
        let retry: HashSet<String> = pending.iter().map(|r| r.path.clone()).collect();
        let mut list = pending.clone();
        assert!(!finish_receipts(&mut list, &pending, &retry));
        assert_eq!(list, pending);
        // nach der Freigabe: archivieren; ist eine Markierung wirklich weg, verschwindet nur ihre Quittung
        std::fs::remove_file(&b.path).unwrap();
        assert!(matches!(receipt_step(&dir, &a, &pending), ReceiptStep::Archive(ref cur, ref orig) if cur.same_file(&a) && orig == "a.nzb"));
        assert_eq!(receipt_step(&dir, &b, &pending), ReceiptStep::Done);
        let retry: HashSet<String> = [a.path.clone()].into();
        assert!(finish_receipts(&mut list, &pending, &retry));
        assert_eq!(list, [a]);
    }

    #[test]
    fn leerer_ordner_behaelt_eintraege_und_quittungen() {
        let d = tempfile::tempdir().unwrap();
        let dir = d.path().join("watch");
        std::fs::create_dir(&dir).unwrap();
        let a = marker(&dir, "a.nzb", "eins");
        std::fs::remove_file(&a.path).unwrap();
        let one = std::slice::from_ref(&a);
        // leer (Einhängepunkt ohne Laufwerk): nicht „weg“
        assert!(!dir_has_entries(&dir));
        assert_eq!(receipt_step(&dir, &a, one), ReceiptStep::Retry);
        assert_eq!(tidy_watch_imports(&dir, vec![a.clone()]).0, one);
        // irgendein Eintrag: die Markierung ist wirklich weg
        std::fs::write(dir.join("x.txt"), "x").unwrap();
        assert_eq!(receipt_step(&dir, &a, one), ReceiptStep::Done);
        assert!(tidy_watch_imports(&dir, vec![a.clone()]).0.is_empty());
        // Ordner fehlt ganz: ebenfalls behalten
        std::fs::remove_dir_all(&dir).unwrap();
        assert_eq!(receipt_step(&dir, &a, one), ReceiptStep::Retry);
    }

    #[test]
    fn verlorenes_umbenennen_behaelt_quittung_aus_dem_letzten_lauf() {
        let d = tempfile::tempdir().unwrap();
        let dir = d.path();
        let a = marker(dir, "a.nzb", "eins");
        std::fs::rename(&a.path, dir.join("a.nzb")).unwrap();
        let restored = WatchImport { restored: true, ..a.clone() };
        assert_eq!(receipt_step(dir, &restored, std::slice::from_ref(&restored)), ReceiptStep::Retry);
        // Quittung aus diesem Lauf: neu abgelegte Datei, die alte Quittung ist erledigt
        assert_eq!(receipt_step(dir, &a, std::slice::from_ref(&a)), ReceiptStep::Done);
        std::fs::write(dir.join("a.nzb"), "andere").unwrap();
        assert_eq!(receipt_step(dir, &restored, std::slice::from_ref(&restored)), ReceiptStep::Done);
    }

    #[test]
    fn quittung_veraendert_oder_fremd() {
        let d = tempfile::tempdir().unwrap();
        let dir = d.path();
        let a = marker(dir, "a.nzb", "eins");
        // andere Größe: nicht archivieren, mit den aktuellen Werten merken
        let old = WatchImport { size: a.size + 1, ..a.clone() };
        assert_eq!(receipt_step(dir, &old, std::slice::from_ref(&old)), ReceiptStep::Changed(a.clone(), "a.nzb".into()));
        // eine zweite Quittung für genau diese Datei erledigt das Archivieren
        let pending = vec![old.clone(), a.clone()];
        assert_eq!(receipt_step(dir, &pending[0], &pending), ReceiptStep::Done);
        assert_eq!(receipt_step(dir, &pending[1], &pending), ReceiptStep::Archive(a.clone(), "a.nzb".into()));
        // Pfad außerhalb des überwachten Ordners
        let other = WatchImport { path: "/anderswo/x.nzb.wird-hinzugefuegt".into(), ..a.clone() };
        assert_eq!(receipt_step(dir, &other, std::slice::from_ref(&other)), ReceiptStep::Done);
    }

    #[test]
    fn nachweis_nur_bei_aenderung_schreiben() {
        let e = |p: &str, size| WatchImport { path: p.into(), size, mtime: 1, job_id: None, job_done: false, restored: false };
        let old = vec![e("/w/a", 1), e("/w/b", 2)];
        assert!(has_watch_imports(&old, &[e("/w/b", 2)]));
        assert!(has_watch_imports(&old, &[e("/w/b", 2), e("/w/a", 1)]));
        assert!(!has_watch_imports(&old, &[e("/w/b", 3)]), "andere Größe");
        assert!(!has_watch_imports(&old, &[e("/w/a", 1), e("/w/c", 1)]), "neuer Pfad");
        assert!(!has_watch_imports(&[], &[e("/w/a", 1)]));
    }

    #[test]
    fn aufraeumen_fehlend_unveraendert_veraendert() {
        let d = tempfile::tempdir().unwrap();
        let dir = d.path();
        let a = marker(dir, "a.nzb", "eins"); // wird gelöscht
        let b = marker(dir, "b.nzb", "zwei"); // wird verändert
        let c = marker(dir, "c.nzb", "drei"); // unverändert
        let e = marker(dir, "e.nzb", "fünf"); // unverändert, identisches Archiv liegt schon da (Absturz)
        let long = dir.join(WATCH_LONG_DIR);
        std::fs::create_dir(&long).unwrap();
        std::fs::write(long.join("lang.nzb"), "lang").unwrap();
        let l = watch_import_id(&long.join("lang.nzb")).unwrap();
        let foreign = WatchImport { path: "/anderswo/x.nzb.wird-hinzugefuegt".into(), ..a.clone() };
        let odd = WatchImport { path: dir.join("kein-nzb.txt.wird-hinzugefuegt").to_string_lossy().into_owned(), ..a.clone() };
        std::fs::remove_file(&a.path).unwrap();
        std::fs::write(&b.path, "zwei, aber länger").unwrap();
        std::fs::write(dir.join("e.nzb.hinzugefuegt"), "fünf").unwrap();
        std::fs::write(dir.join("c.nzb.hinzugefuegt"), "älteres Archiv").unwrap();
        let list = vec![a, b.clone(), c, e, l, foreign.clone(), odd.clone()];
        let (keep, failed) = tidy_watch_imports(dir, list);
        assert!(failed.is_empty(), "{failed:?}");
        // der Eintrag der veränderten Markierung bleibt unverändert (alte Werte), fremde Einträge ebenso
        assert_eq!(keep, [b, foreign, odd]);
        assert_eq!(names(dir), [".neobinz-import", "b.nzb.wird-hinzugefuegt", "c.nzb.hinzugefuegt", "c.nzb.hinzugefuegt.1", "e.nzb.hinzugefuegt", "lang.nzb.hinzugefuegt"]);
        assert_eq!(std::fs::read_to_string(dir.join("c.nzb.hinzugefuegt")).unwrap(), "älteres Archiv");
        assert_eq!(std::fs::read_to_string(dir.join("c.nzb.hinzugefuegt.1")).unwrap(), "drei");
        assert_eq!(std::fs::read_to_string(dir.join("b.nzb.wird-hinzugefuegt")).unwrap(), "zwei, aber länger");
        assert!(names(&long).is_empty());
        // zweiter Durchlauf (nächster Start): nichts ändert sich mehr
        let (again, failed) = tidy_watch_imports(dir, keep.clone());
        assert_eq!(again, keep);
        assert!(failed.is_empty());
    }

    #[cfg(unix)]
    #[test]
    fn aufraeumen_archivieren_scheitert_oder_nicht_abfragbar() {
        let d = tempfile::tempdir().unwrap();
        if !chmod_works(d.path()) {
            return;
        }
        let dir = d.path().join("watch");
        std::fs::create_dir(&dir).unwrap();
        let a = marker(&dir, "a.nzb", "eins");
        let gone = WatchImport { path: dir.join("weg.nzb.wird-hinzugefuegt").to_string_lossy().into_owned(), ..a.clone() };
        let list = vec![a.clone(), gone];
        // Ordner nur lesbar: Archivieren scheitert, der Eintrag bleibt; der Eintrag ohne Markierung fällt weg
        chmod(&dir, 0o555);
        let (keep, failed) = tidy_watch_imports(&dir, list.clone());
        chmod(&dir, 0o755);
        assert_eq!(keep, std::slice::from_ref(&a));
        assert_eq!(failed.len(), 1);
        assert_eq!((failed[0].0.as_path(), failed[0].1.as_str()), (Path::new(&a.path), "a.nzb"));
        assert!(!failed[0].2.is_empty());
        assert_eq!(names(&dir), ["a.nzb.wird-hinzugefuegt"], "keine tmp-Reste");
        // Ordner nicht betretbar: nichts ist abfragbar, alle Einträge bleiben (auch der ohne Markierung)
        chmod(&dir, 0o444);
        let (keep, failed) = tidy_watch_imports(&dir, list.clone());
        chmod(&dir, 0o755);
        assert_eq!(keep, list);
        assert!(failed.is_empty());
        // wieder schreibbar: archiviert, Liste leer
        let (keep, failed) = tidy_watch_imports(&dir, list);
        assert!(keep.is_empty() && failed.is_empty());
        assert_eq!(names(&dir), ["a.nzb.hinzugefuegt"]);
    }
}
