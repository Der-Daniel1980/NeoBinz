//! Automatische Updates über die GitHub-Releases des eigenen Repos.
//!
//! Ablauf: suchen (höchstens täglich) → laden → SHA-256 gegen `SHA256SUMS` prüfen → vormerken. Eingespielt wird erst
//! beim Beenden, beim nächsten Start oder über „Jetzt aktualisieren“.
//!
//! Ordner `update` neben dem Programm (Vertrag auch mit `build/windows/Setup.cs`, Option `/UPDATE`):
//!   aktiv.lock    jede laufende Instanz hält sie gemeinsam, wer einspielt, allein
//!   status.json   vorgemerkte Version, Probelauf, übersprungene Versionen
//!   neu\          entpackte neue Fassung
//!   alt\          vorige Fassung (bleibt für den Rückweg liegen)
//!   tausch.txt    Protokoll eines laufenden Tauschs: „vor“ oder „zurueck“, danach die Namen
//! Das Programm wird beim Tausch als Letztes ersetzt, beim Rückweg als Erstes: Ein Abbruch hinterlässt immer eine
//! startfähige Fassung, die beim nächsten Start aufräumt ([`recover`]).
use crate::engine::VERSION;
use nb_core::config::{data_dir, write_text_atomic};
use nb_core::util::now_ms;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::fs::File;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicU8, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

const REPO: &str = "Der-Daniel1980/NeoBinz";
const SUMS: &str = "SHA256SUMS";
const EXE: &str = if cfg!(windows) { "NeoBinz.exe" } else { "neobinz" };
const DAY_MS: i64 = 24 * 3600 * 1000;
const MAX_JSON: u64 = 2 * 1024 * 1024;
const MAX_SUMS: u64 = 64 * 1024;
const MAX_PACKAGE: u64 = 100 * 1024 * 1024;
/// So oft wird ein Paket höchstens eingespielt, wenn dabei etwas dazwischenkommt (z. B. Datei gesperrt).
const MAX_ATTEMPTS: u32 = 5;
/// Hat sich eine neue Version nach so vielen Starts nicht als gestartet gemeldet, geht es zurück zur alten.
const MAX_TRIAL_STARTS: u32 = 1;
const FIRST_CHECK: Duration = Duration::from_secs(if cfg!(feature = "update-test") { 1 } else { 20 });
/// So lange muss eine neue Version laufen, bis sie als gestartet gilt.
const CONFIRM_AFTER: Duration = Duration::from_secs(3);

type Res<T> = Result<T, String>;

// ------------------------------------------------------------------ Adressen
/// Testbauten (`--features update-test`) dürfen einen lokalen Server fragen, das fertige Programm nur GitHub.
#[cfg(feature = "update-test")]
fn test_base() -> Option<String> {
    std::env::var("NEOBINZ_UPDATE_TEST_URL").ok().filter(|u| u.starts_with("http://127.0.0.1:"))
}
#[cfg(not(feature = "update-test"))]
fn test_base() -> Option<String> {
    None
}

fn latest_url() -> String {
    format!("{}/repos/{REPO}/releases/latest", test_base().unwrap_or_else(|| "https://api.github.com".into()))
}
/// Die Adresse wird selbst gebaut, nicht aus der Antwort übernommen.
fn asset_url(version: &str, name: &str) -> String {
    format!("{}/{REPO}/releases/download/v{version}/{name}", test_base().unwrap_or_else(|| "https://github.com".into()))
}
pub fn release_page(version: &str) -> String {
    format!("https://github.com/{REPO}/releases/tag/v{version}")
}

fn client(total: Duration) -> Res<reqwest::Client> {
    reqwest::Client::builder()
        .use_preconfigured_tls(crate::http::tls_config())
        .https_only(!cfg!(feature = "update-test"))
        .redirect(reqwest::redirect::Policy::limited(5))
        .connect_timeout(Duration::from_secs(15))
        .read_timeout(Duration::from_secs(30))
        .timeout(total)
        .user_agent(format!("NeoBinz/{VERSION}"))
        .build()
        .map_err(|e| e.to_string())
}

// ------------------------------------------------------------------ Versionen und Prüfsummen
/// Nur `X.Y.Z` bzw. `vX.Y.Z` aus Ziffern; alles andere (Vorabversionen, „-node“) gilt nicht als Version.
fn parse_version(s: &str) -> Option<[u64; 3]> {
    let s = s.strip_prefix('v').unwrap_or(s);
    let mut out = [0; 3];
    let mut parts = s.split('.');
    for o in &mut out {
        let p = parts.next()?;
        if p.is_empty() || p.len() > 9 || !p.bytes().all(|b| b.is_ascii_digit()) {
            return None;
        }
        *o = p.parse().ok()?;
    }
    parts.next().is_none().then_some(out)
}

fn is_newer(candidate: &str, current: &str) -> bool {
    matches!((parse_version(candidate), parse_version(current)), (Some(a), Some(b)) if a > b)
}

#[derive(Debug, PartialEq, Eq)]
struct Release {
    version: String,
    /// Größe des passenden Pakets laut GitHub; `None`: Paket oder Prüfsummen fehlen
    size: Option<u64>,
}

/// Wertet die Antwort von GitHub aus. `Ok(None)`: Entwurf, Vorabversion oder keine NeoBinz-Versionsnummer.
fn read_release(v: &Value, package: impl Fn(&str) -> String) -> Res<Option<Release>> {
    let tag = v["tag_name"].as_str().ok_or("Antwort von GitHub ohne Versionsnummer")?;
    if v["draft"].as_bool() == Some(true) || v["prerelease"].as_bool() == Some(true) {
        return Ok(None);
    }
    let Some(n) = parse_version(tag) else { return Ok(None) };
    let version = format!("{}.{}.{}", n[0], n[1], n[2]);
    let name = package(&version);
    let size_of = |n: &str| v["assets"].as_array()?.iter().find(|a| a["name"].as_str() == Some(n))?["size"].as_u64();
    let size = size_of(SUMS).and(size_of(&name));
    Ok(Some(Release { version, size }))
}

/// SHA-256 von `name` aus einer `SHA256SUMS`-Datei; widersprüchliche oder fehlende Einträge ergeben `None`.
fn sum_for(text: &str, name: &str) -> Option<String> {
    let mut found: Option<String> = None;
    for line in text.lines() {
        let Some((sum, file)) = line.trim().split_once(char::is_whitespace) else { continue };
        let file = file.trim_start();
        if file.strip_prefix('*').unwrap_or(file) != name {
            continue;
        }
        let sum = sum.to_ascii_lowercase();
        if sum.len() != 64 || !sum.bytes().all(|b| b.is_ascii_hexdigit()) || found.as_ref().is_some_and(|f| *f != sum) {
            return None;
        }
        found = Some(sum);
    }
    found
}

fn sha256_file(p: &Path) -> std::io::Result<String> {
    let mut f = File::open(p)?;
    let mut ctx = ring::digest::Context::new(&ring::digest::SHA256);
    let mut buf = vec![0u8; 64 * 1024];
    loop {
        match f.read(&mut buf)? {
            0 => return Ok(hex::encode(ctx.finish())),
            n => ctx.update(&buf[..n]),
        }
    }
}

// ------------------------------------------------------------------ Gemerkter Stand
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct Pending {
    version: String,
    file: String,
    sha256: String,
    attempts: u32,
}

/// Eine frisch eingespielte Version, die noch nicht bewiesen hat, dass sie startet.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct Trial {
    version: String,
    from: String,
    starts: u32,
    /// Start gescheitert, aber nicht wegen der Version (z. B. Port belegt)
    excused: bool,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct Status {
    last_check: i64,
    latest: Option<String>,
    pending: Option<Pending>,
    trial: Option<Trial>,
    /// Versionen, die hier nicht starteten: nie wieder versuchen
    bad: Vec<String>,
    /// „Aktualisiert auf Version X“ noch nicht angezeigt
    updated_to: Option<String>,
    error: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Kind {
    /// Windows, mit dem Setup installiert
    #[cfg_attr(not(windows), allow(dead_code))]
    Setup,
    /// Linux, mit `install.sh` aus dem tar.gz installiert
    #[cfg_attr(windows, allow(dead_code))]
    Archive,
    /// nur auf die neue Version hinweisen
    Notify,
}

impl Kind {
    fn package(self, version: &str) -> String {
        if cfg!(windows) { format!("NeoBinz-Setup-{version}.exe") } else { format!("neobinz-{version}-linux-x64.tar.gz") }
    }
}

/// Programmordner und die Dateien des Updaters.
#[derive(Debug, Clone)]
struct Place {
    dir: PathBuf,
    kind: Kind,
}

impl Place {
    fn up(&self) -> PathBuf {
        self.dir.join("update")
    }
    fn exe(&self) -> PathBuf {
        self.dir.join(EXE)
    }
    fn journal(&self) -> PathBuf {
        self.up().join("tausch.txt")
    }
    fn status_path(&self) -> PathBuf {
        if self.kind == Kind::Notify { data_dir().join("update.json") } else { self.up().join("status.json") }
    }
    fn load(&self) -> Status {
        std::fs::read_to_string(self.status_path()).ok().and_then(|t| serde_json::from_str(&t).ok()).unwrap_or_default()
    }
    /// Liest den Stand, ändert ihn und schreibt ihn zurück; andere Instanzen warten so lange.
    fn change<T>(&self, f: impl FnOnce(&mut Status) -> T) -> Res<T> {
        static LOCAL: Mutex<()> = Mutex::new(());
        let _l = LOCAL.lock().unwrap();
        let path = self.status_path();
        let lock = open_lock(&path.with_extension("lock")).map_err(|e| e.to_string())?;
        lock.lock().map_err(|e| e.to_string())?;
        let mut s = self.load();
        let before = s.clone();
        let out = f(&mut s);
        if s != before {
            let text = serde_json::to_string_pretty(&s).map_err(|e| e.to_string())?;
            write_text_atomic(&path, &text).map_err(|e| format!("Update-Stand nicht gespeichert: {e}"))?;
        }
        Ok(out)
    }

    fn detect(exe: &Path) -> Self {
        let dir = exe.parent().map(Path::to_path_buf).unwrap_or_default();
        let mut p = Self { dir, kind: Kind::Notify };
        if !cfg!(target_arch = "x86_64") || exe.file_name().is_none_or(|n| !n.eq_ignore_ascii_case(EXE)) {
            return p;
        }
        #[cfg(windows)]
        if registry::installed_in(&p.dir) && p.dir.join("Uninstall.exe").is_file() {
            p.kind = Kind::Setup;
        }
        // nur das tar.gz legt diese Datei neben das Programm, das .deb nicht
        #[cfg(target_os = "linux")]
        if p.dir.join("neobinz-mime.xml").is_file() {
            p.kind = Kind::Archive;
        }
        if p.kind != Kind::Notify && open_lock(&p.up().join("aktiv.lock")).is_err() {
            p.kind = Kind::Notify; // Ordner nicht beschreibbar
        }
        p
    }
}

fn open_lock(p: &Path) -> std::io::Result<File> {
    if let Some(d) = p.parent() {
        std::fs::create_dir_all(d)?;
    }
    File::options().read(true).write(true).create(true).truncate(false).open(p)
}

// ------------------------------------------------------------------ Dateien tauschen
fn remove_any(p: &Path) -> std::io::Result<()> {
    match std::fs::symlink_metadata(p) {
        Ok(m) if m.is_dir() => std::fs::remove_dir_all(p),
        Ok(_) => std::fs::remove_file(p),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(e),
    }
}

/// Leert einen Ordner des Updaters. Ein Programm darin, das noch läuft (z. B. eine alte KI-Schnittstelle `--mcp`), lässt
/// sich unter Windows nicht löschen, aber umbenennen: Es wird beiseitegelegt und später entfernt.
fn clear_dir(up: &Path, name: &str) -> std::io::Result<()> {
    let d = up.join(name);
    let exe = d.join(EXE);
    if exe.exists() && std::fs::remove_file(&exe).is_err() {
        std::fs::rename(&exe, up.join(format!("weg-{}", nb_core::config::random_hex(4))))?;
    }
    remove_any(&d)
}

fn clean_leftovers(up: &Path) {
    for e in std::fs::read_dir(up).into_iter().flatten().flatten() {
        let n = e.file_name().to_string_lossy().into_owned();
        if n.starts_with("weg-") || n == "defekt" {
            let _ = remove_any(&e.path());
        }
    }
}

/// Umbenennen; Virenscanner halten frische Dateien unter Windows manchmal kurz fest.
fn move_path(from: &Path, to: &Path) -> std::io::Result<()> {
    let mut n = 0;
    loop {
        match std::fs::rename(from, to) {
            Err(e) if cfg!(windows) && e.kind() == std::io::ErrorKind::PermissionDenied && n < 12 => {
                n += 1;
                std::thread::sleep(Duration::from_millis(250));
            }
            r => return r,
        }
    }
}

/// Legt `new` an die Stelle des (vielleicht laufenden) Programms `exe` und hebt das bisherige unter `keep` auf.
/// Mit einem zweiten Namen für die alte Datei geschieht das Ersetzen in einem Schritt; nur wo das nicht geht, wird
/// zweimal umbenannt.
fn replace_exe(new: &Path, exe: &Path, keep: &Path) -> std::io::Result<()> {
    if !exe.exists() {
        return move_path(new, exe);
    }
    let _ = std::fs::remove_file(keep);
    if std::fs::hard_link(exe, keep).is_ok() {
        if std::fs::rename(new, exe).is_ok() {
            return Ok(());
        }
        let _ = std::fs::remove_file(keep);
    }
    move_path(exe, keep)?;
    move_path(new, exe).inspect_err(|_| {
        let _ = std::fs::rename(keep, exe);
    })
}

fn write_journal(p: &Place, direction: &str, items: &[String]) -> std::io::Result<()> {
    nb_core::config::write_file_durable(&p.journal(), format!("{direction}\n{}\n", items.join("\n")).as_bytes())
}

/// Namen direkt in einem Ordner, das Programm zuletzt.
fn items_in(d: &Path) -> std::io::Result<Vec<String>> {
    let mut v = vec![];
    for e in std::fs::read_dir(d)? {
        v.push(e?.file_name().to_string_lossy().into_owned());
    }
    v.sort_by_key(|n| (n == EXE, n.clone()));
    Ok(v)
}

/// Tauscht die Dateien aus `neu` gegen die im Programmordner; die alten landen in `alt`. (Windows: macht das Setup.)
#[cfg_attr(windows, allow(dead_code))]
fn swap_in(p: &Place) -> std::io::Result<()> {
    let (neu, alt) = (p.up().join("neu"), p.up().join("alt"));
    let items = items_in(&neu)?;
    if items.last().map(String::as_str) != Some(EXE) {
        return Err(std::io::Error::other("Programmdatei fehlt im Paket"));
    }
    clear_dir(&p.up(), "alt")?;
    std::fs::create_dir_all(&alt)?;
    write_journal(p, "vor", &items)?;
    for n in &items {
        let (from, to, keep) = (neu.join(n), p.dir.join(n), alt.join(n));
        if n == EXE {
            replace_exe(&from, &to, &keep)?;
        } else {
            if to.exists() {
                move_path(&to, &keep)?;
            }
            move_path(&from, &to)?;
        }
    }
    nb_core::config::sync_dir(&p.dir);
    std::fs::remove_file(p.journal())?;
    clear_dir(&p.up(), "neu")
}

/// Holt die Dateien aus `alt` zurück, das Programm zuerst. Darf mehrmals laufen.
fn bring_back(p: &Place, items: &[String]) -> std::io::Result<()> {
    let (alt, broken) = (p.up().join("alt"), p.up().join("defekt"));
    std::fs::create_dir_all(&broken)?;
    for n in items.iter().rev() {
        let (from, to) = (alt.join(n), p.dir.join(n));
        if !from.exists() {
            continue;
        }
        if n == EXE {
            replace_exe(&from, &to, &p.up().join(format!("weg-{}", nb_core::config::random_hex(4))))?;
        } else {
            if to.exists() {
                let trash = broken.join(n);
                remove_any(&trash)?;
                move_path(&to, &trash)?;
            }
            move_path(&from, &to)?;
        }
    }
    nb_core::config::sync_dir(&p.dir);
    Ok(())
}

/// Bringt einen unterbrochenen Tausch zu Ende: Fehlt nur noch das Aufräumen, bleibt die neue Fassung, sonst kommt die alte
/// vollständig zurück. Nur mit alleiniger Sperre aufrufen.
fn recover(p: &Place) -> std::io::Result<()> {
    let Ok(text) = std::fs::read_to_string(p.journal()) else { return Ok(()) };
    let mut lines = text.lines();
    let back = lines.next() == Some("zurueck");
    let mut items: Vec<String> = lines
        .filter(|n| !n.is_empty() && !n.contains(['/', '\\']) && *n != ".." && *n != "." && !n.eq_ignore_ascii_case("update"))
        .map(str::to_string)
        .collect();
    items.sort_by_key(|n| (n == EXE, n.clone()));
    let new_exe = p.up().join("neu").join(EXE);
    if back || new_exe.exists() || !p.exe().exists() {
        if !back && p.exe().exists() {
            // Das Programm selbst war noch nicht an der Reihe: Die Datei in „alt“ ist nur ihr zweiter Name.
            let _ = std::fs::remove_file(p.up().join("alt").join(EXE));
        }
        bring_back(p, &items)?;
    }
    std::fs::remove_file(p.journal())?;
    let _ = clear_dir(&p.up(), "neu");
    clean_leftovers(&p.up());
    Ok(())
}

/// Zurück zur vorigen Version; `version` wird hier nie wieder versucht.
fn roll_back(p: &Place, version: &str, why: &str) -> Res<()> {
    let alt = p.up().join("alt");
    let fail = |e: std::io::Error| format!("Rückkehr zur vorigen Version: {e}");
    let complete = alt.join(EXE).is_file();
    if complete {
        // zuerst das Protokoll: Ab hier führt auch ein Abbruch beim nächsten Start zurück
        write_journal(p, "zurueck", &items_in(&alt).map_err(fail)?).map_err(fail)?;
    }
    let from = p.change(|s| {
        if !s.bad.iter().any(|b| b == version) {
            s.bad.push(version.to_string());
        }
        let from = s.trial.take().map(|t| t.from).unwrap_or_default();
        s.pending = None;
        s.updated_to = None;
        s.error = Some(format!("Version {version} ließ sich nicht starten ({why}). NeoBinz ist zur vorigen Version zurückgekehrt."));
        from
    })?;
    remove_packages(p, None);
    if !complete {
        return Err("die vorige Version fehlt".into());
    }
    let r = recover(p).map_err(fail);
    if p.exe().is_file() {
        #[cfg(windows)]
        registry::set_version(&p.dir, &from);
        #[cfg(not(windows))]
        let _ = from;
    }
    r
}

/// Löscht geladene Pakete (auch halbe) bis auf `keep`.
fn remove_packages(p: &Place, keep: Option<&str>) {
    for e in std::fs::read_dir(p.up()).into_iter().flatten().flatten() {
        let n = e.file_name().to_string_lossy().into_owned();
        let ours = n.starts_with("NeoBinz-Setup-") || (n.starts_with("neobinz-") && n.contains("-linux-x64.tar.gz"));
        if ours && Some(n.as_str()) != keep {
            let _ = std::fs::remove_file(e.path());
        }
    }
}

// ------------------------------------------------------------------ Einspielen
/// Entpackt den Ordner `neobinz` des tar.gz nach `to`. Nur gewöhnliche Dateien und Ordner, keine Links, keine Pfade nach außen.
#[cfg(target_os = "linux")]
fn unpack(package: &Path, version: &str, to: &Path) -> Res<()> {
    use std::os::unix::fs::OpenOptionsExt;
    use std::path::Component;
    const MAX_TOTAL: u64 = 400 * 1024 * 1024;
    let err = |e: std::io::Error| format!("Entpacken: {e}");
    let mut tar = tar::Archive::new(flate2::read::GzDecoder::new(File::open(package).map_err(err)?));
    std::fs::create_dir_all(to).map_err(err)?;
    let (mut total, mut count) = (0u64, 0usize);
    for entry in tar.entries().map_err(err)? {
        let mut entry = entry.map_err(err)?;
        let path = entry.path().map_err(err)?.into_owned();
        let mut parts = vec![];
        for c in path.components() {
            match c {
                Component::Normal(n) => parts.push(n.to_os_string()),
                Component::CurDir => {}
                _ => return Err(format!("unerlaubter Pfad im Paket: {}", path.display())),
            }
        }
        if parts.first().is_none_or(|n| *n != *format!("neobinz-{version}-linux-x64")) {
            return Err(format!("unerwarteter Pfad im Paket: {}", path.display()));
        }
        if parts.get(1).is_none_or(|n| n != "neobinz") || parts.len() < 3 {
            continue; // install.sh, uninstall.sh und die Ordner selbst
        }
        let rel: PathBuf = parts[2..].iter().collect();
        if rel.components().next().is_some_and(|c| c.as_os_str() == "update") {
            return Err("unerwarteter Ordner im Paket: update".into());
        }
        let target = to.join(&rel);
        let kind = entry.header().entry_type();
        count += 1;
        total = total.saturating_add(entry.size());
        if total > MAX_TOTAL || count > 10_000 {
            return Err("Paket zu groß".into());
        }
        if kind.is_dir() {
            std::fs::create_dir_all(&target).map_err(err)?;
        } else if kind.is_file() {
            if let Some(d) = target.parent() {
                std::fs::create_dir_all(d).map_err(err)?;
            }
            let mode = if rel == Path::new(EXE) { 0o755 } else { 0o644 };
            let mut f = std::fs::OpenOptions::new().write(true).create_new(true).mode(mode).open(&target).map_err(err)?;
            let n = std::io::copy(&mut entry, &mut f).map_err(err)?;
            if n != entry.size() {
                return Err("Paket unvollständig".into());
            }
            f.sync_all().map_err(err)?;
        } else {
            return Err(format!("unerlaubter Eintrag im Paket: {}", path.display()));
        }
    }
    if !to.join(EXE).is_file() {
        return Err("Programmdatei fehlt im Paket".into());
    }
    Ok(())
}

fn command(exe: &Path) -> Command {
    #[allow(unused_mut)]
    let mut c = Command::new(exe);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        c.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    }
    c
}

/// Wartet höchstens `limit` auf das Ende; danach wird das (selbst gestartete) Programm beendet.
fn wait_limited(child: &mut Child, limit: Duration) -> Option<std::process::ExitStatus> {
    let t0 = Instant::now();
    loop {
        match child.try_wait() {
            Ok(Some(s)) => return Some(s),
            Ok(None) if t0.elapsed() < limit => std::thread::sleep(Duration::from_millis(50)),
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                return None;
            }
        }
    }
}

fn spawn_retry(c: &mut Command) -> std::io::Result<Child> {
    let mut n = 0;
    loop {
        match c.spawn() {
            // eine eben geschriebene Programmdatei kann noch kurz als „in Benutzung“ gelten
            Err(e) if e.kind() == std::io::ErrorKind::ExecutableFileBusy && n < 20 => {
                n += 1;
                std::thread::sleep(Duration::from_millis(100));
            }
            r => return r,
        }
    }
}

/// Startet die neue Fassung zur Probe: richtige Versionsnummer, danach ein kompletter Start mit leerem Datenordner.
fn try_out(exe: &Path, version: &str) -> Res<()> {
    let mut child = spawn_retry(command(exe).arg("--version").stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::null()))
        .map_err(|e| e.to_string())?;
    let mut out = child.stdout.take();
    let status = wait_limited(&mut child, Duration::from_secs(30)).ok_or("keine Antwort")?;
    let mut text = String::new();
    if let Some(o) = out.as_mut() {
        let _ = o.take(1000).read_to_string(&mut text);
    }
    if !status.success() || text.trim() != version {
        return Err(format!("meldet Version „{}“, {status}", text.trim()));
    }
    let mut child = spawn_retry(command(exe).arg("--update-probe").stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null()))
        .map_err(|e| e.to_string())?;
    match wait_limited(&mut child, Duration::from_secs(60)) {
        Some(s) if s.success() => Ok(()),
        Some(s) => Err(format!("Probestart: {s}")),
        None => Err("Probestart ohne Ergebnis".into()),
    }
}

/// Spielt die vorgemerkte Version ein. Nur mit alleiniger Sperre aufrufen; danach läuft hier noch das alte Programm.
fn install_pending(p: &Place) -> Res<String> {
    recover(p).map_err(|e| format!("Aufräumen: {e}"))?;
    let pending = p.change(|s| {
        let pe = s.pending.as_mut()?;
        pe.attempts += 1;
        Some(pe.clone())
    })?;
    let pe = pending.ok_or("kein Update vorgemerkt")?;
    let drop_it = |why: String| -> String {
        let _ = p.change(|s| {
            s.pending = None;
            s.error = Some(why.clone());
        });
        remove_packages(p, None);
        why
    };
    if !is_newer(&pe.version, VERSION) || pe.file != p.kind.package(&pe.version) {
        return Err(drop_it("Das vorgemerkte Update passt nicht mehr.".into()));
    }
    if pe.attempts > MAX_ATTEMPTS {
        let _ = p.change(|s| s.bad.push(pe.version.clone()));
        return Err(drop_it(format!("Version {} ließ sich {MAX_ATTEMPTS}-mal nicht einspielen und wird übersprungen.", pe.version)));
    }
    let package = p.up().join(&pe.file);
    // unter Windows bis zum Ende offen halten: andere dürfen lesen, aber nicht mehr ändern
    let mut open = File::options();
    open.read(true);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        open.share_mode(1);
    }
    let hold = open.open(&package).map_err(|e| drop_it(format!("Das geladene Update fehlt: {e}")))?;
    if sha256_file(&package).map_err(|e| e.to_string())? != pe.sha256 {
        drop(hold);
        return Err(drop_it("Das geladene Update ist beschädigt und wurde gelöscht.".into()));
    }
    clear_dir(&p.up(), "neu").map_err(|e| format!("Aufräumen: {e}"))?;
    p.change(|s| s.trial = Some(Trial { version: pe.version.clone(), from: VERSION.into(), ..Default::default() }))?;
    let swapped = swap_files(p, &package, &pe.version);
    if let Err(why) = swapped {
        recover(p).map_err(|e| format!("{why}; Aufräumen: {e}"))?;
        let _ = clear_dir(&p.up(), "neu");
        p.change(|s| {
            s.trial = None;
            s.error = Some(format!("Version {} ließ sich nicht einspielen: {why}", pe.version));
        })?;
        return Err(why);
    }
    if let Err(why) = try_out(&p.exe(), &pe.version) {
        roll_back(p, &pe.version, &why)?;
        return Err(why);
    }
    p.change(|s| {
        s.pending = None;
        s.error = None;
    })?;
    drop(hold);
    remove_packages(p, None);
    Ok(pe.version)
}

#[cfg(windows)]
fn swap_files(p: &Place, setup: &Path, _version: &str) -> Res<()> {
    let mut child = command(setup)
        .args(["/S", "/UPDATE"])
        .arg(format!("/D={}", p.dir.display()))
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|e| format!("Setup: {e}"))?;
    match wait_limited(&mut child, Duration::from_secs(300)) {
        Some(s) if s.success() && !p.journal().exists() => Ok(()),
        Some(s) => Err(format!("Setup: {s}")),
        None => Err("Setup ohne Ergebnis".into()),
    }
}
#[cfg(target_os = "linux")]
fn swap_files(p: &Place, package: &Path, version: &str) -> Res<()> {
    unpack(package, version, &p.up().join("neu"))?;
    swap_in(p).map_err(|e| e.to_string())
}
#[cfg(not(any(windows, target_os = "linux")))]
fn swap_files(_p: &Place, _package: &Path, _version: &str) -> Res<()> {
    Err("auf diesem System nicht möglich".into())
}

// ------------------------------------------------------------------ Sperre
/// Alleinige Sperre, wenn keine andere NeoBinz-Instanz aus diesem Ordner läuft.
fn exclusive(p: &Place) -> Option<File> {
    let f = open_lock(&p.up().join("aktiv.lock")).ok()?;
    f.try_lock().ok()?;
    Some(f)
}

fn spawn_app(p: &Place, args: &[String]) -> std::io::Result<Child> {
    let mut c = Command::new(p.exe());
    c.args(args).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        c.creation_flags(0x0800_0000 | 0x0000_0008 | 0x0000_0200);
    }
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        c.process_group(0);
    }
    spawn_retry(&mut c)
}

/// Startet die eben eingespielte Version und wartet, bis sie sich als gestartet meldet. Klappt das nicht: zurück zur alten.
fn start_new(p: &Place, version: &str, args: &[String]) {
    // Als systemd-Dienst endet mit diesem Prozess der ganze Dienst: dann an Ort und Stelle weitermachen.
    // Den Rückweg übernimmt dort der Startzähler (MAX_TRIAL_STARTS).
    #[cfg(unix)]
    if std::env::var("SYSTEMD_EXEC_PID").is_ok_and(|v| v == std::process::id().to_string()) {
        use std::os::unix::process::CommandExt;
        let e = Command::new(p.exe()).args(args).exec();
        eprintln!("Neustart: {e}");
    }
    let why = match spawn_app(p, args) {
        Err(e) => e.to_string(),
        Ok(mut child) => {
            let t0 = Instant::now();
            loop {
                let ended = child.try_wait().ok().flatten();
                match p.load().trial {
                    Some(t) if t.version == version => {
                        if t.excused {
                            return;
                        }
                        if let Some(s) = ended {
                            if t.starts == 0 && s.success() {
                                return; // hat nur an eine andere laufende Instanz übergeben
                            }
                            break s.to_string();
                        }
                    }
                    _ => return, // bestätigt
                }
                if t0.elapsed() > Duration::from_secs(120) {
                    let _ = child.kill();
                    let _ = child.wait();
                    break "keine Rückmeldung".to_string();
                }
                std::thread::sleep(Duration::from_millis(200));
            }
        }
    };
    let Some(_ex) = wait_exclusive(p) else { return };
    let r = roll_back(p, version, &why);
    drop(_ex);
    match r {
        Ok(()) => {
            let _ = spawn_app(p, args);
        }
        Err(e) => eprintln!("{e}"),
    }
}

/// Eine eben beendete Instanz gibt die Sperre manchmal erst kurz danach frei.
fn wait_exclusive(p: &Place) -> Option<File> {
    for _ in 0..50 {
        if let Some(f) = exclusive(p) {
            return Some(f);
        }
        std::thread::sleep(Duration::from_millis(100));
    }
    None
}

// ------------------------------------------------------------------ Laufender Betrieb
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
enum Phase {
    Idle,
    Checking,
    Downloading,
    Installing,
}

/// Was nach dem Beenden geschehen soll.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(u8)]
pub enum AfterStop {
    Nothing = 0,
    Install = 1,
    InstallAndRestart = 2,
}

pub struct Updater {
    place: Place,
    /// gemeinsame Sperre, solange diese Instanz läuft
    shared: Mutex<Option<File>>,
    phase: Mutex<Phase>,
    after_stop: AtomicU8,
    working: tokio::sync::Mutex<()>,
    changed: Mutex<Option<Box<dyn Fn() + Send + Sync>>>,
    trial: bool,
}

pub enum Begin {
    /// normal weiterstarten
    Run(Arc<Updater>),
    /// eine andere Fassung läuft jetzt
    Exit,
}

/// Beim Start, bevor etwas geladen wird: Unterbrochenes aufräumen, eine nicht startende Version zurücknehmen und eine
/// vorgemerkte einspielen. `args`: Startoptionen für den Neustart.
pub fn begin(exe: &Path, auto: bool, args: &[String]) -> Begin {
    let p = Place::detect(exe);
    let make = |shared: Option<File>, trial: bool| {
        Begin::Run(Arc::new(Updater {
            place: p.clone(),
            shared: Mutex::new(shared),
            phase: Mutex::new(Phase::Idle),
            after_stop: AtomicU8::new(0),
            working: tokio::sync::Mutex::new(()),
            changed: Mutex::new(None),
            trial,
        }))
    };
    if p.kind == Kind::Notify {
        return make(None, false);
    }
    let mut trial = false;
    if let Some(ex) = exclusive(&p) {
        if let Err(e) = recover(&p) {
            eprintln!("Update aufräumen: {e}");
        }
        clean_leftovers(&p.up());
        let s = p.load();
        match &s.trial {
            Some(t) if t.version == VERSION && t.starts >= MAX_TRIAL_STARTS => {
                let r = roll_back(&p, VERSION, "mehrfach abgestürzt");
                drop(ex);
                if r.is_ok() && spawn_app(&p, args).is_ok() {
                    return Begin::Exit;
                }
                return make(None, false);
            }
            Some(t) if t.version == VERSION => {
                trial = true;
                let _ = p.change(|s| {
                    if let Some(t) = s.trial.as_mut() {
                        t.starts += 1;
                        t.excused = false;
                    }
                });
            }
            Some(_) => {
                let _ = p.change(|s| s.trial = None);
            }
            None => {}
        }
        if s.pending.as_ref().is_some_and(|pe| !is_newer(&pe.version, VERSION)) {
            let _ = p.change(|s| s.pending = None);
            remove_packages(&p, None);
        } else if s.pending.is_some() && auto && !trial {
            match install_pending(&p) {
                Ok(v) => {
                    drop(ex);
                    start_new(&p, &v, args);
                    return Begin::Exit;
                }
                Err(e) => eprintln!("Update: {e}"),
            }
        }
        drop(ex);
    }
    let Ok(f) = open_lock(&p.up().join("aktiv.lock")) else { return make(None, trial) };
    if f.try_lock_shared().is_ok() {
        return make(Some(f), trial);
    }
    // Ein anderer Prozess spielt gerade ein Update ein: abwarten und dann die neue Fassung starten.
    for _ in 0..600 {
        std::thread::sleep(Duration::from_millis(200));
        if f.try_lock_shared().is_ok() {
            let _ = f.unlock();
            if spawn_app(&p, args).is_ok() {
                return Begin::Exit;
            }
            break;
        }
    }
    make(None, trial)
}

impl Updater {
    /// Ohne Funktion, für den Probestart.
    pub fn idle() -> Arc<Self> {
        Arc::new(Self {
            place: Place { dir: PathBuf::new(), kind: Kind::Notify },
            shared: Mutex::new(None),
            phase: Mutex::new(Phase::Idle),
            after_stop: AtomicU8::new(0),
            working: tokio::sync::Mutex::new(()),
            changed: Mutex::new(None),
            trial: false,
        })
    }

    pub fn on_change(&self, f: impl Fn() + Send + Sync + 'static) {
        *self.changed.lock().unwrap() = Some(Box::new(f));
    }
    fn notify(&self) {
        if let Some(f) = self.changed.lock().unwrap().as_ref() {
            f();
        }
    }
    fn set_phase(&self, ph: Phase) {
        *self.phase.lock().unwrap() = ph;
        self.notify();
    }

    /// Stand für die Oberfläche.
    pub fn view(&self) -> Value {
        let s = self.place.load();
        let latest = s.latest.filter(|v| is_newer(v, VERSION) && !s.bad.contains(v));
        json!({
            "version": VERSION,
            "canInstall": self.place.kind != Kind::Notify,
            "phase": *self.phase.lock().unwrap(),
            "latest": latest,
            "ready": s.pending.map(|p| p.version).filter(|v| is_newer(v, VERSION)),
            "url": latest.as_deref().map(release_page),
            "lastCheck": s.last_check,
            "error": s.error,
            "updatedTo": s.updated_to.filter(|v| v == VERSION),
        })
    }

    pub fn seen(&self) {
        let _ = self.place.change(|s| s.updated_to = None);
    }

    /// Geladene und geprüfte Version, die eingespielt werden kann.
    pub fn ready_version(&self) -> Option<String> {
        if self.place.kind == Kind::Notify {
            return None;
        }
        self.place.load().pending.map(|p| p.version).filter(|v| is_newer(v, VERSION))
    }

    /// Der Start ist gescheitert, aber nicht wegen dieser Version (z. B. Port belegt).
    pub fn excuse(&self) {
        if self.trial {
            let _ = self.place.change(|s| {
                if let Some(t) = s.trial.as_mut() {
                    t.starts = 0;
                    t.excused = true;
                }
            });
        }
    }

    /// Diese Version läuft: Probe bestanden. `Some`: gerade aktualisiert.
    pub fn confirm(&self) -> Option<&'static str> {
        if !self.trial {
            return None;
        }
        let ok = self.place.change(|s| {
            if s.trial.take_if(|t| t.version == VERSION).is_none() {
                return false;
            }
            s.updated_to = Some(VERSION.into());
            s.error = None;
            true
        });
        self.notify();
        matches!(ok, Ok(true)).then_some(VERSION)
    }

    pub fn request(&self, what: AfterStop) {
        self.after_stop.store(what as u8, Ordering::SeqCst);
        if what == AfterStop::InstallAndRestart {
            self.set_phase(Phase::Installing);
        }
    }

    /// Nach dem vollständigen Beenden: vorgemerktes Update einspielen und auf Wunsch neu starten.
    pub fn finish(&self, args: &[String]) {
        let what = self.after_stop.load(Ordering::SeqCst);
        if what == AfterStop::Nothing as u8 {
            return;
        }
        let restart = what == AfterStop::InstallAndRestart as u8;
        *self.shared.lock().unwrap() = None;
        let p = &self.place;
        let result = match wait_exclusive(p) {
            Some(_ex) => install_pending(p),
            None => {
                let why = "Eine andere NeoBinz-Instanz läuft noch. Das Update folgt später.".to_string();
                let _ = p.change(|s| s.error = Some(why.clone()));
                Err(why)
            }
        };
        match result {
            Ok(v) if restart => start_new(p, &v, args),
            Ok(_) => {}
            Err(e) => {
                eprintln!("Update: {e}");
                if restart {
                    let _ = spawn_app(p, args);
                }
            }
        }
    }

    /// Fragt GitHub nach der neuesten Version. `download`: eine neue gleich laden und prüfen.
    pub async fn check(&self, download: bool) -> Res<()> {
        let Ok(_w) = self.working.try_lock() else { return Err("Es läuft schon eine Suche.".into()) };
        self.set_phase(Phase::Checking);
        let r = self.check_inner(download).await;
        if let Err(e) = &r {
            let _ = self.place.change(|s| {
                if e.counts {
                    s.last_check = now_ms();
                }
                s.error = Some(e.text.clone());
            });
        }
        self.set_phase(Phase::Idle);
        r.map_err(|e| e.text)
    }

    async fn check_inner(&self, download: bool) -> Result<(), CheckError> {
        let p = &self.place;
        let body = fetch_small(&client(Duration::from_secs(60))?, &latest_url(), MAX_JSON).await?;
        let v: Value = serde_json::from_slice(&body).map_err(|_| "Antwort von GitHub nicht lesbar".to_string())?;
        let rel = read_release(&v, |ver| p.kind.package(ver))?;
        let bad = p.change(|s| {
            s.last_check = now_ms();
            s.latest = rel.as_ref().map(|r| r.version.clone());
            s.error = None;
            s.bad.clone()
        })?;
        let Some(rel) = rel.filter(|r| is_newer(&r.version, VERSION)) else { return Ok(()) };
        if bad.contains(&rel.version) {
            return Err(format!("Version {} startete auf diesem Rechner nicht und wird übersprungen.", rel.version).into());
        }
        if p.kind == Kind::Notify || !download {
            return Ok(());
        }
        let size = rel.size.ok_or_else(|| format!("Im Release {} fehlen Paket oder Prüfsummen.", rel.version))?;
        if size > MAX_PACKAGE {
            return Err("Das Update-Paket ist unerwartet groß.".to_string().into());
        }
        self.set_phase(Phase::Downloading);
        self.download(&rel.version, size).await
    }

    async fn download(&self, version: &str, size: u64) -> Result<(), CheckError> {
        let p = &self.place;
        let name = p.kind.package(version);
        let file = p.up().join(&name);
        let known = p.load().pending.filter(|pe| pe.version == version);
        if known.is_some_and(|pe| sha256_file(&file).is_ok_and(|h| h == pe.sha256)) {
            return Ok(());
        }
        // eine zweite Instanz mit anderem Datenordner lädt vielleicht gerade dasselbe
        let lock = open_lock(&p.up().join("laden.lock")).map_err(|e| e.to_string())?;
        if lock.try_lock().is_err() {
            return Ok(());
        }
        let http = client(Duration::from_secs(20 * 60))?;
        let sums = fetch_small(&http, &asset_url(version, SUMS), MAX_SUMS).await?;
        let want = sum_for(&String::from_utf8_lossy(&sums), &name).ok_or_else(|| format!("Für {name} fehlt eine gültige Prüfsumme."))?;
        let part = p.up().join(format!("{name}.teil"));
        let got = fetch_file(&http, &asset_url(version, &name), &part, size).await;
        match got {
            Ok(h) if h == want => {}
            other => {
                let _ = std::fs::remove_file(&part);
                other?;
                return Err(format!("Die Prüfsumme von {name} stimmt nicht. Der Download wurde gelöscht.").into());
            }
        }
        std::fs::rename(&part, &file).map_err(|e| format!("Update speichern: {e}"))?;
        p.change(|s| s.pending = Some(Pending { version: version.into(), file: name.clone(), sha256: want, attempts: 0 }))?;
        remove_packages(p, Some(&name));
        Ok(())
    }

    /// Im Hintergrund: kurz nach dem Start und dann höchstens einmal täglich suchen, solange `auto` es erlaubt.
    pub fn spawn_daily(self: &Arc<Self>, auto: impl Fn() -> bool + Send + Sync + 'static, log: impl Fn(&'static str, String) + Send + Sync + 'static) {
        let me = self.clone();
        tokio::spawn(async move {
            tokio::time::sleep(FIRST_CHECK).await;
            loop {
                let last = me.place.load().last_check;
                let now = now_ms();
                if auto() && (last > now || now - last >= DAY_MS) {
                    match me.check(true).await {
                        Ok(()) => {
                            let v = me.view();
                            if let Some(r) = v["ready"].as_str() {
                                log("info", format!("Update auf Version {r} ist geladen und geprüft – wird beim Beenden oder beim nächsten Start eingespielt"));
                            } else if let Some(l) = v["latest"].as_str() {
                                log("info", format!("Neue Version {l} verfügbar: {}", release_page(l)));
                            }
                        }
                        // still weiterarbeiten: nur ein Eintrag im Protokoll
                        Err(e) => log("info", format!("Update-Suche: {e}")),
                    }
                }
                tokio::time::sleep(Duration::from_secs(3600)).await;
            }
        });
    }

    /// Meldet die Version nach kurzer Laufzeit als gestartet.
    pub fn spawn_confirm(self: &Arc<Self>, log: impl Fn(&'static str, String) + Send + 'static) {
        let me = self.clone();
        tokio::spawn(async move {
            tokio::time::sleep(CONFIRM_AFTER).await;
            if let Some(v) = me.confirm() {
                log("info", format!("Aktualisiert auf Version {v}"));
            }
        });
    }
}

// ------------------------------------------------------------------ Laden
struct CheckError {
    text: String,
    /// GitHub hat geantwortet: gilt als heutige Suche. Ohne Verbindung wird später noch einmal gefragt.
    counts: bool,
}
impl From<String> for CheckError {
    fn from(text: String) -> Self {
        Self { text, counts: true }
    }
}
impl From<&str> for CheckError {
    fn from(text: &str) -> Self {
        text.to_string().into()
    }
}
impl From<reqwest::Error> for CheckError {
    fn from(e: reqwest::Error) -> Self {
        let text = if e.is_timeout() { "Zeitüberschreitung beim Kontakt mit GitHub" } else { "GitHub ist nicht erreichbar" };
        Self { text: text.into(), counts: false }
    }
}

async fn get(http: &reqwest::Client, url: &str) -> Result<reqwest::Response, CheckError> {
    let r = http.get(url).send().await?;
    match r.status().as_u16() {
        200 => Ok(r),
        403 | 429 => Err("GitHub nimmt gerade keine weiteren Anfragen an. Bitte später erneut versuchen.".into()),
        c => Err(format!("GitHub antwortet mit Fehler {c}").into()),
    }
}

async fn fetch_small(http: &reqwest::Client, url: &str, max: u64) -> Result<Vec<u8>, CheckError> {
    let mut r = get(http, url).await?;
    let mut out = vec![];
    while let Some(c) = r.chunk().await? {
        if (out.len() + c.len()) as u64 > max {
            return Err("Antwort von GitHub ist zu groß".into());
        }
        out.extend_from_slice(&c);
    }
    Ok(out)
}

/// Lädt nach `to` und gibt die SHA-256 zurück; genau `size` Bytes, sonst Fehler.
async fn fetch_file(http: &reqwest::Client, url: &str, to: &Path, size: u64) -> Result<String, CheckError> {
    let mut r = get(http, url).await?;
    let mut f = File::create(to).map_err(|e| format!("Update speichern: {e}"))?;
    let mut ctx = ring::digest::Context::new(&ring::digest::SHA256);
    let mut n = 0u64;
    while let Some(c) = r.chunk().await? {
        n += c.len() as u64;
        if n > size {
            return Err("Das Update-Paket ist größer als angegeben.".into());
        }
        ctx.update(&c);
        f.write_all(&c).map_err(|e| format!("Update speichern: {e}"))?;
    }
    if n != size {
        return Err("Das Update-Paket kam nicht vollständig an.".into());
    }
    f.sync_all().map_err(|e| format!("Update speichern: {e}"))?;
    Ok(hex::encode(ctx.finish()))
}

// ------------------------------------------------------------------ Eintrag unter „Installierte Apps“ (Windows)
#[cfg(windows)]
mod registry {
    use std::path::Path;
    use windows_sys::Win32::System::Registry::{HKEY_CURRENT_USER, REG_SZ, RRF_RT_REG_SZ, RegGetValueW, RegSetKeyValueW};

    // Testbauten nutzen einen eigenen Eintrag (wie Setup.cs mit UPDATETEST)
    const KEY: &str = if cfg!(feature = "update-test") {
        r"Software\Microsoft\Windows\CurrentVersion\Uninstall\NeoBinzUpdateTest"
    } else {
        r"Software\Microsoft\Windows\CurrentVersion\Uninstall\NeoBinz"
    };

    fn wide(s: &str) -> Vec<u16> {
        s.encode_utf16().chain(std::iter::once(0)).collect()
    }

    pub fn read(key: &str, name: &str) -> Option<String> {
        let (k, n) = (wide(key), wide(name));
        let mut buf = vec![0u16; 1024];
        let mut len = (buf.len() * 2) as u32;
        let r = unsafe {
            RegGetValueW(HKEY_CURRENT_USER, k.as_ptr(), n.as_ptr(), RRF_RT_REG_SZ, std::ptr::null_mut(), buf.as_mut_ptr().cast(), &mut len)
        };
        (r == 0).then(|| String::from_utf16_lossy(&buf[..(len as usize / 2).min(buf.len())]).trim_end_matches('\0').to_string())
    }

    fn write(key: &str, name: &str, value: &str) {
        let (k, n, v) = (wide(key), wide(name), wide(value));
        unsafe { RegSetKeyValueW(HKEY_CURRENT_USER, k.as_ptr(), n.as_ptr(), REG_SZ, v.as_ptr().cast(), (v.len() * 2) as u32) };
    }

    pub fn same_dir(a: &str, b: &Path) -> bool {
        let norm = |s: &str| s.replace('/', "\\").trim_end_matches('\\').to_lowercase();
        !a.is_empty() && norm(a) == norm(&b.to_string_lossy())
    }

    pub fn installed_in(dir: &Path) -> bool {
        read(KEY, "InstallLocation").is_some_and(|l| same_dir(&l, dir))
    }

    pub fn set_version(dir: &Path, version: &str) {
        if !version.is_empty() && installed_in(dir) {
            write(KEY, "DisplayVersion", version);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn write(p: &Path, text: &str) {
        std::fs::create_dir_all(p.parent().unwrap()).unwrap();
        std::fs::write(p, text).unwrap();
    }
    fn read(p: &Path) -> String {
        std::fs::read_to_string(p).unwrap_or_else(|_| "–".into())
    }
    /// Programmordner mit alter Fassung, entpackter neuer Fassung und einer fremden Datei
    fn place() -> (tempfile::TempDir, Place) {
        let d = tempfile::tempdir().unwrap();
        let p = Place { dir: d.path().to_path_buf(), kind: Kind::Archive };
        for (base, v) in [(p.dir.clone(), "alt"), (p.up().join("neu"), "neu")] {
            write(&base.join(EXE), v);
            write(&base.join("tools/par2"), v);
            write(&base.join("README.md"), v);
        }
        write(&p.up().join("neu/zusatz.txt"), "neu");
        write(&p.dir.join("daten/config.json"), "eigene Daten");
        (d, p)
    }
    fn versions(p: &Place) -> [String; 3] {
        [read(&p.exe()), read(&p.dir.join("tools/par2")), read(&p.dir.join("README.md"))]
    }

    #[test]
    fn versions_are_compared_as_numbers() {
        assert!(is_newer("0.10.0", "0.9.9"));
        assert!(is_newer("v1.0.0", "0.99.99"));
        assert!(!is_newer("0.9.0", "0.9.0"));
        assert!(!is_newer("0.8.12", "0.9.0"));
        for bad in ["0.7.5-node", "1.0", "1.0.0.0", "1.0.0-beta", "", "v", "1..0", "a.b.c", "1.0.+1", "99999999999.0.0"] {
            assert!(!is_newer(bad, "0.0.1"), "{bad}");
        }
    }

    #[test]
    fn only_finished_releases_count() {
        let name = |v: &str| format!("paket-{v}");
        let r = |tag: &str, pre: bool, draft: bool| json!({ "tag_name": tag, "prerelease": pre, "draft": draft,
            "assets": [{ "name": "SHA256SUMS", "size": 200 }, { "name": "paket-1.2.3", "size": 5 }] });
        assert_eq!(read_release(&r("v1.2.3", false, false), name).unwrap(), Some(Release { version: "1.2.3".into(), size: Some(5) }));
        assert_eq!(read_release(&r("v1.2.3", true, false), name).unwrap(), None);
        assert_eq!(read_release(&r("v1.2.3", false, true), name).unwrap(), None);
        assert_eq!(read_release(&r("v1.2.3-node", false, false), name).unwrap(), None);
        assert_eq!(read_release(&r("v1.2.4", false, false), name).unwrap().unwrap().size, None, "Paket fehlt");
        assert!(read_release(&json!({ "message": "Not Found" }), name).is_err());
        let no_sums = json!({ "tag_name": "v1.2.3", "assets": [{ "name": "paket-1.2.3", "size": 5 }] });
        assert_eq!(read_release(&no_sums, name).unwrap().unwrap().size, None, "Prüfsummen fehlen");
    }

    #[test]
    fn checksum_must_be_unambiguous() {
        let (a, b) = ("a".repeat(64), "b".repeat(64));
        assert_eq!(sum_for(&format!("{b}  andere.exe\n{a}  x.exe\n"), "x.exe"), Some(a.clone()));
        assert_eq!(sum_for(&format!("{} *x.exe\r\n", a.to_uppercase()), "x.exe"), Some(a.clone()));
        assert_eq!(sum_for(&format!("{a}  x.exe\n{b}  x.exe\n"), "x.exe"), None);
        assert_eq!(sum_for(&format!("{a}  ordner/x.exe\n"), "x.exe"), None);
        assert_eq!(sum_for("kurz  x.exe\n", "x.exe"), None);
        assert_eq!(sum_for("", "x.exe"), None);
    }

    #[test]
    fn addresses_are_https_and_fixed() {
        if cfg!(feature = "update-test") {
            return;
        }
        assert_eq!(latest_url(), "https://api.github.com/repos/Der-Daniel1980/NeoBinz/releases/latest");
        assert_eq!(asset_url("1.2.3", SUMS), "https://github.com/Der-Daniel1980/NeoBinz/releases/download/v1.2.3/SHA256SUMS");
    }

    #[test]
    fn swap_and_way_back() {
        let (_d, p) = place();
        swap_in(&p).unwrap();
        assert_eq!(versions(&p), ["neu", "neu", "neu"]);
        assert!(!p.journal().exists() && !p.up().join("neu").exists());
        p.change(|s| s.trial = Some(Trial { version: "9.9.9".into(), from: "0.1.0".into(), ..Default::default() })).unwrap();
        roll_back(&p, "9.9.9", "Test").unwrap();
        assert_eq!(versions(&p), ["alt", "alt", "alt"]);
        let s = p.load();
        assert_eq!((s.bad, s.trial), (vec!["9.9.9".to_string()], None));
        assert!(!p.journal().exists());
        assert_eq!(read(&p.dir.join("daten/config.json")), "eigene Daten");
        clean_leftovers(&p.up());
        assert!(items_in(&p.up()).unwrap().iter().all(|n| !n.starts_with("weg-") && n != "defekt"));
    }

    /// Bricht den Tausch nach jedem einzelnen Schritt ab: Danach läuft immer eine vollständige Fassung.
    #[test]
    fn interrupted_swap_always_leaves_one_complete_version() {
        for stop in 0..=8 {
            let (_d, p) = place();
            let (neu, alt) = (p.up().join("neu"), p.up().join("alt"));
            std::fs::create_dir_all(&alt).unwrap();
            let items = items_in(&neu).unwrap();
            write_journal(&p, "vor", &items).unwrap();
            let mut step = 0;
            let mut go = || {
                step += 1;
                step <= stop
            };
            'swap: for n in &items {
                let (from, to, keep) = (neu.join(n), p.dir.join(n), alt.join(n));
                if n == EXE {
                    if !go() { break 'swap; }
                    std::fs::hard_link(&to, &keep).unwrap();
                    if !go() { break 'swap; }
                    std::fs::rename(&from, &to).unwrap();
                } else {
                    if to.exists() {
                        if !go() { break 'swap; }
                        std::fs::rename(&to, &keep).unwrap();
                    }
                    if !go() { break 'swap; }
                    std::fs::rename(&from, &to).unwrap();
                }
            }
            assert!(p.exe().exists(), "nach Schritt {stop} fehlt das Programm");
            recover(&p).unwrap();
            recover(&p).unwrap();
            let want = if stop >= 7 { "neu" } else { "alt" };
            assert_eq!(versions(&p), [want, want, want], "nach Schritt {stop}");
            assert!(!p.journal().exists());
        }
    }

    #[test]
    fn interrupted_way_back_is_finished() {
        let (_d, p) = place();
        swap_in(&p).unwrap();
        let alt = p.up().join("alt");
        write_journal(&p, "zurueck", &items_in(&alt).unwrap()).unwrap();
        // nur das Programm kam schon zurück
        replace_exe(&alt.join(EXE), &p.exe(), &p.up().join("weg-1")).unwrap();
        assert_eq!(versions(&p), ["alt", "neu", "neu"]);
        recover(&p).unwrap();
        assert_eq!(versions(&p), ["alt", "alt", "alt"]);
    }

    #[test]
    fn journal_cannot_reach_other_folders() {
        let (_d, p) = place();
        write(&p.up().join("alt/a"), "x");
        write(&p.journal(), "zurueck\n../a\nupdate\n..\n");
        recover(&p).unwrap();
        assert!(p.up().join("alt/a").exists());
        assert_eq!(versions(&p), ["alt", "alt", "alt"]);
    }

    #[test]
    fn damaged_package_is_deleted_and_changes_nothing() {
        let (_d, p) = place();
        let name = p.kind.package("99.0.0");
        write(&p.up().join(&name), "verändert");
        p.change(|s| s.pending = Some(Pending { version: "99.0.0".into(), file: name.clone(), sha256: "0".repeat(64), attempts: 0 })).unwrap();
        assert!(install_pending(&p).unwrap_err().contains("beschädigt"));
        assert!(!p.up().join(&name).exists());
        assert_eq!(p.load().pending, None);
        assert_eq!(versions(&p), ["alt", "alt", "alt"]);
    }

    #[test]
    fn older_or_equal_pending_version_is_dropped() {
        for v in [VERSION, "0.0.1"] {
            let (_d, p) = place();
            p.change(|s| s.pending = Some(Pending { version: v.into(), file: p.kind.package(v), ..Default::default() })).unwrap();
            assert!(install_pending(&p).is_err());
            assert_eq!(p.load().pending, None);
            assert_eq!(versions(&p), ["alt", "alt", "alt"]);
        }
    }

    #[test]
    fn other_instance_blocks_the_update() {
        let (_d, p) = place();
        let running = open_lock(&p.up().join("aktiv.lock")).unwrap();
        running.lock_shared().unwrap();
        assert!(exclusive(&p).is_none());
        drop(running);
        assert!(exclusive(&p).is_some());
    }

    #[cfg(windows)]
    #[test]
    fn install_folder_is_compared_like_windows_does() {
        assert!(registry::same_dir(r"C:\A b\NeoBinz\", Path::new(r"c:\a b\neobinz")));
        assert!(!registry::same_dir(r"C:\A", Path::new(r"C:\B")));
        assert!(!registry::same_dir("", Path::new("")));
    }

    #[cfg(target_os = "linux")]
    mod package {
        use super::*;
        use std::os::unix::fs::PermissionsExt;

        fn targz(d: &Path, add: impl FnOnce(&mut tar::Builder<flate2::write::GzEncoder<File>>)) -> PathBuf {
            let f = d.join("p.tar.gz");
            let mut b = tar::Builder::new(flate2::write::GzEncoder::new(File::create(&f).unwrap(), flate2::Compression::fast()));
            add(&mut b);
            b.into_inner().unwrap().finish().unwrap();
            f
        }
        fn file(b: &mut tar::Builder<flate2::write::GzEncoder<File>>, name: &str, kind: tar::EntryType, text: &str) {
            let mut h = tar::Header::new_gnu();
            // Namen direkt setzen: Builder würde „..“ ablehnen
            h.as_old_mut().name[..name.len()].copy_from_slice(name.as_bytes());
            h.set_size(text.len() as u64);
            h.set_entry_type(kind);
            if kind.is_symlink() {
                h.set_link_name("/etc/passwd").unwrap();
            }
            h.set_cksum();
            b.append(&h, text.as_bytes()).unwrap();
        }
        const ROOT: &str = "neobinz-1.2.3-linux-x64";

        #[test]
        fn takes_only_the_program_folder() {
            let d = tempfile::tempdir().unwrap();
            let f = targz(d.path(), |b| {
                file(b, &format!("{ROOT}/install.sh"), tar::EntryType::Regular, "nein");
                file(b, &format!("{ROOT}/neobinz/neobinz"), tar::EntryType::Regular, "programm");
                file(b, &format!("{ROOT}/neobinz/licenses/LICENSE.txt"), tar::EntryType::Regular, "MIT");
            });
            let to = d.path().join("neu");
            unpack(&f, "1.2.3", &to).unwrap();
            assert_eq!(items_in(&to).unwrap(), ["licenses", "neobinz"]);
            assert_eq!(std::fs::metadata(to.join("neobinz")).unwrap().permissions().mode() & 0o777, 0o755);
            assert!(unpack(&f, "1.2.4", &d.path().join("x")).is_err(), "falsche Version im Paket");
        }

        #[test]
        fn rejects_paths_and_links_leading_out() {
            for (name, kind) in [
                (format!("{ROOT}/neobinz/../../../boese"), tar::EntryType::Regular),
                ("/tmp/boese".to_string(), tar::EntryType::Regular),
                ("../boese".to_string(), tar::EntryType::Regular),
                (format!("{ROOT}/neobinz/link"), tar::EntryType::Symlink),
                (format!("{ROOT}/neobinz/hart"), tar::EntryType::Link),
                (format!("{ROOT}/neobinz/update/status.json"), tar::EntryType::Regular),
            ] {
                let d = tempfile::tempdir().unwrap();
                let f = targz(d.path(), |b| {
                    file(b, &format!("{ROOT}/neobinz/neobinz"), tar::EntryType::Regular, "programm");
                    file(b, &name, kind, if kind.is_file() { "x" } else { "" });
                });
                assert!(unpack(&f, "1.2.3", &d.path().join("a/b/neu")).is_err(), "{name}");
                assert!(!d.path().join("boese").exists() && !d.path().join("a/boese").exists());
            }
        }

        #[test]
        fn cut_off_package_is_an_error() {
            let d = tempfile::tempdir().unwrap();
            let f = targz(d.path(), |b| file(b, &format!("{ROOT}/neobinz/neobinz"), tar::EntryType::Regular, &"abc".repeat(50_000)));
            let data = std::fs::read(&f).unwrap();
            std::fs::write(&f, &data[..data.len() / 2]).unwrap();
            assert!(unpack(&f, "1.2.3", &d.path().join("neu")).is_err());
        }
    }
}
