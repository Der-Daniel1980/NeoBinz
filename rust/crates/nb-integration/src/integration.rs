//! Systemintegration: .nzb-Dateizuordnung (Windows-Registry / Linux-Desktop) und NZB-Monkey-Konfiguration.
use regex::Regex;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::future::Future;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::sync::{Arc, LazyLock};

/// Programmaufruf für die Dateizuordnung. In der Rust-Ausgabe genügt der Pfad der ausführbaren Datei.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Launcher {
    pub command: String,
    pub args: Vec<String>,
}

impl Launcher {
    /// Launcher für das laufende Programm (`neobinz.exe` bzw. `neobinz`), ohne weitere Argumente.
    pub fn current() -> Self {
        let command = std::env::current_exe()
            .map(|p| p.to_string_lossy().into_owned())
            .unwrap_or_else(|_| if cfg!(windows) { "neobinz.exe".into() } else { "neobinz".into() });
        Self { command, args: vec![] }
    }
}

/// Ergebnis eines Programmaufrufs: Exit-Code (None = nicht startbar/abgebrochen) und Ausgabe (stdout + stderr).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RunOutput {
    pub code: Option<i32>,
    pub output: String,
}

/// Zukunft eines [`RunFn`]-Aufrufs.
pub type RunFuture = Pin<Box<dyn Future<Output = RunOutput> + Send>>;
/// Startet ein Programm (zum Einschleusen in Tests, damit nie die echte Registry angefasst wird).
pub type RunFn = Arc<dyn Fn(String, Vec<String>) -> RunFuture + Send + Sync>;

/// Macht aus einer async-Funktion einen [`RunFn`].
pub fn run_fn<F, Fut>(f: F) -> RunFn
where
    F: Fn(String, Vec<String>) -> Fut + Send + Sync + 'static,
    Fut: Future<Output = RunOutput> + Send + 'static,
{
    Arc::new(move |c, a| Box::pin(f(c, a)))
}

/// Umgebung für die Integrationsfunktionen; leere Felder = echtes System.
#[derive(Clone, Default)]
pub struct IntegrationEnv {
    /// Node-Namen: "win32", "linux", "darwin", …
    pub platform: Option<String>,
    pub home: Option<PathBuf>,
    pub run: Option<RunFn>,
    /// Umgebungsvariablen (Standard: die des Prozesses)
    pub env: Option<HashMap<String, String>>,
}

const PROG_ID: &str = "NeoBinz.nzb";

/// Plattformname wie `process.platform`.
pub fn current_platform() -> &'static str {
    match std::env::consts::OS {
        "windows" => "win32",
        "macos" => "darwin",
        other => other,
    }
}

/// Startet ein echtes Programm (ohne Shell, ohne Fenster, stdin leer).
pub async fn default_run(cmd: String, args: Vec<String>) -> RunOutput {
    let mut c = tokio::process::Command::new(&cmd);
    c.args(&args).stdin(std::process::Stdio::null()).kill_on_drop(true);
    #[cfg(windows)]
    {
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        c.creation_flags(CREATE_NO_WINDOW);
    }
    match c.output().await {
        Ok(o) => {
            let mut output = String::from_utf8_lossy(&o.stdout).into_owned();
            output.push_str(&String::from_utf8_lossy(&o.stderr));
            RunOutput { code: o.status.code(), output }
        }
        Err(e) => RunOutput { code: None, output: e.to_string() },
    }
}

impl IntegrationEnv {
    fn platform(&self) -> String {
        self.platform.clone().unwrap_or_else(|| current_platform().to_string())
    }
    fn home(&self) -> PathBuf {
        self.home.clone().unwrap_or_else(nb_core::config::home)
    }
    async fn run(&self, cmd: &str, args: &[String]) -> RunOutput {
        match &self.run {
            Some(f) => f(cmd.to_string(), args.to_vec()).await,
            None => default_run(cmd.to_string(), args.to_vec()).await,
        }
    }
    /// Umgebungsvariable; leer zählt wie nicht gesetzt (wie `e.X || …` in JS).
    fn var(&self, name: &str, case_insensitive: bool) -> Option<String> {
        let v = match &self.env {
            Some(m) => m
                .get(name)
                .cloned()
                .or_else(|| case_insensitive.then(|| m.iter().find(|(k, _)| k.eq_ignore_ascii_case(name)).map(|(_, v)| v.clone())).flatten()),
            None => std::env::var(name).ok(),
        };
        v.filter(|s| !s.is_empty())
    }
}

// ---------------------------------------------------------------- Windows

fn win_quote(s: &str) -> String {
    if s.is_empty() || s.chars().any(|c| c.is_whitespace() || c == '"') {
        format!("\"{}\"", s.replace('"', "\\\""))
    } else {
        s.to_string()
    }
}

/// Befehlszeile für `shell\open\command`: Programm und Argumente, dann `"%1"`.
pub fn build_windows_command_line(l: &Launcher) -> String {
    let parts: Vec<String> = std::iter::once(&l.command).chain(&l.args).map(|s| win_quote(s)).collect();
    format!("{} \"%1\"", parts.join(" "))
}

/// Argumentlisten für reg.exe (nur HKCU).
pub fn build_windows_registry_commands(l: &Launcher) -> Vec<Vec<String>> {
    let base = "HKCU\\Software\\Classes";
    let v = |a: &[&str]| a.iter().map(|s| s.to_string()).collect::<Vec<_>>();
    vec![
        v(&["add", &format!("{base}\\.nzb"), "/ve", "/d", PROG_ID, "/f"]),
        v(&["add", &format!("{base}\\.nzb"), "/v", "Content Type", "/d", "application/x-nzb", "/f"]),
        v(&["add", &format!("{base}\\{PROG_ID}"), "/ve", "/d", "NZB-Datei", "/f"]),
        v(&["add", &format!("{base}\\{PROG_ID}\\DefaultIcon"), "/ve", "/d", &format!("{},0", l.command), "/f"]),
        v(&["add", &format!("{base}\\{PROG_ID}\\shell\\open\\command"), "/ve", "/d", &build_windows_command_line(l), "/f"]),
    ]
}

// ---------------------------------------------------------------- Linux

fn desktop_quote(s: &str) -> String {
    // Desktop-Entry-Spezifikation: Argumente mit Sonderzeichen in "…", dort \ " ` $ mit Backslash, % verdoppeln
    let esc = s.replace('%', "%%");
    if !esc.chars().any(|c| c.is_whitespace() || "\"'\\><~|&;$*?#()`".contains(c)) {
        return esc;
    }
    let mut out = String::from("\"");
    for c in esc.chars() {
        if matches!(c, '\\' | '"' | '`' | '$') {
            out.push('\\');
        }
        out.push(c);
    }
    out.push('"');
    out
}

/// Inhalt von `neobinz.desktop`.
pub fn build_desktop_file(l: &Launcher) -> String {
    let parts: Vec<String> = std::iter::once(&l.command).chain(&l.args).map(|s| desktop_quote(s)).collect();
    let exec = format!("{} %f", parts.join(" "));
    [
        "[Desktop Entry]",
        "Type=Application",
        "Name=NeoBinz",
        "GenericName=Usenet-Downloader",
        "Comment=NZB-Dateien herunterladen",
        &format!("Exec={exec}"),
        "Terminal=false",
        "MimeType=application/x-nzb;",
        "Categories=Network;FileTransfer;",
        "StartupNotify=false",
        "",
    ]
    .join("\n")
}

/// MIME-Paket für application/x-nzb.
pub fn build_mime_xml() -> String {
    [
        "<?xml version=\"1.0\" encoding=\"UTF-8\"?>",
        "<mime-info xmlns=\"http://www.freedesktop.org/standards/shared-mime-info\">",
        "  <mime-type type=\"application/x-nzb\">",
        "    <comment>NZB file</comment>",
        "    <comment xml:lang=\"de\">NZB-Datei</comment>",
        "    <glob pattern=\"*.nzb\"/>",
        "  </mime-type>",
        "</mime-info>",
        "",
    ]
    .join("\n")
}

// ---------------------------------------------------------------- Öffentliche API

async fn write_executable(p: &Path, text: &str) -> std::io::Result<()> {
    let mut o = tokio::fs::OpenOptions::new();
    o.write(true).create(true).truncate(true);
    #[cfg(unix)]
    o.mode(0o755);
    let mut f = o.open(p).await?;
    tokio::io::AsyncWriteExt::write_all(&mut f, text.as_bytes()).await?;
    tokio::io::AsyncWriteExt::flush(&mut f).await
}

async fn register_linux(launcher: &Launcher, env: &IntegrationEnv) -> std::io::Result<String> {
    let home = env.home();
    let apps_dir = home.join(".local").join("share").join("applications");
    let mime_root = home.join(".local").join("share").join("mime");
    tokio::fs::create_dir_all(&apps_dir).await?;
    let desktop = apps_dir.join("neobinz.desktop");
    write_executable(&desktop, &build_desktop_file(launcher)).await?;
    tokio::fs::create_dir_all(mime_root.join("packages")).await?;
    tokio::fs::write(mime_root.join("packages").join("neobinz-nzb.xml"), build_mime_xml()).await?;
    let mut notes: Vec<&str> = vec![];
    let s = |p: &Path| p.to_string_lossy().into_owned();
    if env.run("update-mime-database", &[s(&mime_root)]).await.code != Some(0) {
        notes.push("update-mime-database nicht verfügbar");
    }
    if env.run("update-desktop-database", &[s(&apps_dir)]).await.code != Some(0) {
        notes.push("update-desktop-database nicht verfügbar");
    }
    let xdg = env
        .run("xdg-mime", &["default".into(), "neobinz.desktop".into(), "application/x-nzb".into()])
        .await;
    if xdg.code != Some(0) {
        return Ok(format!(
            "Desktop-Eintrag geschrieben ({}), aber xdg-mime fehlt oder schlug fehl. Installiere „xdg-utils“ und wiederhole den Vorgang, oder wähle NeoBinz beim Öffnen einer .nzb-Datei manuell.",
            desktop.display()
        ));
    }
    let hint = if notes.is_empty() { String::new() } else { format!(" Hinweis: {}.", notes.join(", ")) };
    Ok(format!("NZB-Dateien werden jetzt mit NeoBinz geöffnet.{hint}"))
}

/// Ordnet .nzb-Dateien NeoBinz zu (Windows: HKCU per reg.exe; Linux: Desktop-Datei + xdg-mime).
/// Liefert immer eine lesbare deutsche Meldung, auch bei Fehlern.
pub async fn register_nzb_handler(launcher: &Launcher, env: &IntegrationEnv) -> String {
    let platform = env.platform();
    match platform.as_str() {
        "win32" => {
            for args in build_windows_registry_commands(launcher) {
                let r = env.run("reg.exe", &args).await;
                if r.code != Some(0) {
                    let out: String = r.output.trim().chars().take(200).collect();
                    let why = if out.is_empty() {
                        format!("Code {}", r.code.map_or("null".to_string(), |c| c.to_string()))
                    } else {
                        out
                    };
                    return format!("Registrierung fehlgeschlagen (reg.exe: {why}).");
                }
            }
            "NZB-Dateien werden jetzt mit NeoBinz geöffnet (Windows-Registrierung für den aktuellen Benutzer). Falls Windows weiterhin ein anderes Programm nutzt: Rechtsklick auf eine .nzb-Datei → „Öffnen mit“ → NeoBinz → „Immer“.".into()
        }
        "linux" => register_linux(launcher, env).await.unwrap_or_else(|e| format!("Dateizuordnung fehlgeschlagen: {e}")),
        other => format!("Automatische Dateizuordnung wird auf diesem System ({other}) nicht unterstützt."),
    }
}

async fn is_file(p: &Path) -> bool {
    tokio::fs::metadata(p).await.map(|m| m.is_file()).unwrap_or(false)
}

/// Sucht die NZB-Monkey-Konfiguration. Existiert nur das Programm ohne Konfiguration, wird der künftige Pfad geliefert.
pub async fn find_nzb_monkey_config(env: &IntegrationEnv) -> Option<PathBuf> {
    let home = env.home();
    if env.platform() != "win32" {
        let xdg = env.var("XDG_CONFIG_HOME", false).map(PathBuf::from).unwrap_or_else(|| home.join(".config"));
        for c in [xdg.join("nzb-monkey-go.conf"), home.join(".config").join("nzb-monkey-go.conf")] {
            if is_file(&c).await {
                return Some(c);
            }
        }
        return None;
    }
    let mut dirs: Vec<PathBuf> = vec![];
    if let Some(l) = env.var("LOCALAPPDATA", true) {
        dirs.push(PathBuf::from(l).join("Programs").join("nzb-monkey-go"));
    }
    for name in ["ProgramFiles", "ProgramFiles(x86)"] {
        if let Some(pf) = env.var(name, true) {
            dirs.push(PathBuf::from(pf).join("nzb-monkey-go"));
        }
    }
    let user_profile = env.var("USERPROFILE", true).map(PathBuf::from).unwrap_or_else(|| home.clone());
    for base in [user_profile.join("Downloads"), user_profile.join("Desktop"), user_profile.clone()] {
        let Ok(mut rd) = tokio::fs::read_dir(&base).await else { continue };
        let mut found = vec![];
        while let Ok(Some(d)) = rd.next_entry().await {
            let name = d.file_name().to_string_lossy().into_owned();
            let is_dir = d.file_type().await.map(|t| t.is_dir()).unwrap_or(false);
            if is_dir && name.len() >= 13 && name.is_char_boundary(13) && name[..13].eq_ignore_ascii_case("nzb-monkey-go") {
                found.push(d.path());
            }
        }
        found.sort();
        dirs.extend(found);
    }
    let w = env.run("where", &["nzb-monkey-go".into()]).await;
    if w.code == Some(0) {
        for line in w.output.lines() {
            let l = line.trim();
            if !l.is_empty() {
                let p = Path::new(l);
                dirs.push(p.parent().map(Path::to_path_buf).unwrap_or_else(|| PathBuf::from(".")));
            }
        }
    }
    let mut exe_dir: Option<PathBuf> = None;
    for d in &dirs {
        let cfg = d.join("config.txt");
        if is_file(&cfg).await {
            return Some(cfg);
        }
        if exe_dir.is_none() && is_file(&d.join("nzb-monkey-go.exe")).await {
            exe_dir = Some(d.clone());
        }
    }
    exe_dir.map(|d| d.join("config.txt"))
}

// ---------------------------------------------------------------- NZB-Monkey-Konfiguration (TOML-artig)

/// Ziel für NZB-Monkey: die SABnzbd-kompatible API von NeoBinz.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NzbMonkeyOptions {
    pub host: String,
    pub port: u16,
    pub api_key: String,
}

/// Liefert (quoted, trailing) des Werts hinter `=`.
fn parse_value(rest: &str) -> (bool, String) {
    let t = rest.trim_start();
    if t.starts_with('"') {
        let b = t.as_bytes();
        let mut i = 1;
        while i < b.len() && b[i] != b'"' {
            i += if b[i] == b'\\' { 2 } else { 1 };
        }
        let after = (i + 1).min(b.len());
        // i steht auf '"' (ASCII) oder am Ende → gültige Schnittstelle
        return (true, t.get(after..).unwrap_or("").to_string());
    }
    static COMMENT: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\s+#").expect("Regex"));
    if let Some(m) = COMMENT.find(t) {
        return (false, t[m.start()..].to_string());
    }
    let end = t.trim_end().len();
    (false, t[end..].to_string())
}

fn esc(s: &str) -> String {
    s.replace('\\', "\\\\").replace('"', "\\\"")
}

#[derive(Clone, Copy, PartialEq)]
enum Kind {
    Str,
    Raw,
}

struct Wanted {
    key: &'static str,
    value: String,
    kind: Kind,
}

fn render(it: &Wanted) -> String {
    match it.kind {
        Kind::Str => format!("{} = \"{}\"", it.key, esc(&it.value)),
        Kind::Raw => format!("{} = {}", it.key, it.value),
    }
}

static SECTION_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^\s*\[([^\]]+)\]\s*(#.*)?$").expect("Regex"));
static KEY_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^(\s*)([A-Za-z0-9_.-]+)(\s*=)(.*)$").expect("Regex"));

/// Wendet die gewünschten Einstellungen auf den Konfigurationstext an; Kommentare und fremde Zeilen bleiben unverändert.
/// `default_eol` gilt nur, wenn der Text noch keinen Zeilenumbruch enthält.
pub fn apply_nzb_monkey_config(text: &str, opts: &NzbMonkeyOptions, default_eol: &str) -> String {
    let (bom, text) = match text.strip_prefix('\u{feff}') {
        Some(t) => ("\u{feff}", t),
        None => ("", text),
    };
    let eol = if text.contains("\r\n") {
        "\r\n"
    } else if text.contains('\n') {
        "\n"
    } else {
        default_eol
    };
    let mut lines: Vec<String> = if text.is_empty() {
        vec![]
    } else {
        text.split('\n').map(|l| l.strip_suffix('\r').unwrap_or(l).to_string()).collect()
    };
    if lines.last().is_some_and(|l| l.is_empty()) {
        lines.pop();
    }

    let host = if matches!(opts.host.as_str(), "0.0.0.0" | "::" | "") { "127.0.0.1".to_string() } else { opts.host.clone() };
    let wanted: Vec<(&str, Vec<Wanted>)> = vec![
        ("GENERAL", vec![Wanted { key: "target", value: "SABNZBD".into(), kind: Kind::Str }]),
        (
            "SABNZBD",
            vec![
                Wanted { key: "host", value: host, kind: Kind::Str },
                Wanted { key: "port", value: opts.port.to_string(), kind: Kind::Raw },
                Wanted { key: "ssl", value: "false".into(), kind: Kind::Raw },
                Wanted { key: "nzbkey", value: opts.api_key.clone(), kind: Kind::Str },
                Wanted { key: "basepath", value: String::new(), kind: Kind::Str },
                Wanted { key: "addpaused", value: "false".into(), kind: Kind::Raw },
            ],
        ),
    ];

    for (section, items) in &wanted {
        // Bereich suchen
        let mut start: Option<usize> = None;
        let mut end = lines.len();
        for (i, line) in lines.iter().enumerate() {
            let Some(m) = SECTION_RE.captures(line) else { continue };
            if start.is_some() {
                end = i;
                break;
            }
            if m.get(1).is_some_and(|n| n.as_str().trim().to_uppercase() == *section) {
                start = Some(i);
            }
        }
        let Some(start) = start else {
            if lines.last().is_some_and(|l| !l.trim().is_empty()) {
                lines.push(String::new());
            }
            lines.push(format!("[{section}]"));
            lines.extend(items.iter().map(render));
            continue;
        };
        let mut missing: Vec<&Wanted> = vec![];
        for it in items {
            let mut found = false;
            for line in lines.iter_mut().take(end).skip(start + 1) {
                let Some(m) = KEY_RE.captures(line) else { continue };
                if m[2].to_lowercase() != it.key {
                    continue;
                }
                let (quoted, trailing) = parse_value(&m[4]);
                let quote = it.kind == Kind::Str || quoted;
                let lead_len = m[4].len() - m[4].trim_start().len();
                let sp = if lead_len == 0 { " " } else { &m[4][..lead_len] };
                let value = if quote { format!("\"{}\"", esc(&it.value)) } else { it.value.clone() };
                *line = format!("{}{}{}{}{}{}", &m[1], &m[2], &m[3], sp, value, trailing);
                found = true;
                break;
            }
            if !found {
                missing.push(it);
            }
        }
        if !missing.is_empty() {
            let mut at = end;
            while at > start + 1 && lines[at - 1].trim().is_empty() {
                at -= 1;
            }
            let ins: Vec<String> = missing.iter().map(|w| render(w)).collect();
            lines.splice(at..at, ins);
        }
    }
    format!("{bom}{}{eol}", lines.join(eol))
}

fn native_eol() -> &'static str {
    if cfg!(windows) { "\r\n" } else { "\n" }
}

async fn read_text(p: &Path) -> std::io::Result<String> {
    let b = tokio::fs::read(p).await?;
    Ok(String::from_utf8_lossy(&b).into_owned())
}

async fn configure_inner(path: &Path, opts: &NzbMonkeyOptions) -> std::io::Result<String> {
    let existing = match read_text(path).await {
        Ok(t) => Some(t),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,
        Err(e) => return Err(e),
    };
    let next = apply_nzb_monkey_config(existing.as_deref().unwrap_or(""), opts, native_eol());
    let Some(existing) = existing else {
        if let Some(dir) = path.parent().filter(|d| !d.as_os_str().is_empty()) {
            tokio::fs::create_dir_all(dir).await?;
        }
        tokio::fs::write(path, &next).await?;
        return Ok(format!("NZB-Monkey-Konfiguration neu angelegt: {}", path.display()));
    };
    if next == existing {
        return Ok(format!("NZB-Monkey ist bereits für NeoBinz konfiguriert ({}).", path.display()));
    }
    let bak = PathBuf::from(format!("{}.bak", path.display()));
    let mut note = "";
    if is_file(&bak).await {
        note = " (vorhandene .bak-Sicherung der Originaldatei bleibt erhalten)";
    } else {
        tokio::fs::copy(path, &bak).await?;
    }
    tokio::fs::write(path, &next).await?;
    Ok(format!("NZB-Monkey konfiguriert: {} – Sicherung: {}{note}", path.display(), bak.display()))
}

/// Schreibt die NeoBinz-Einstellungen in eine NZB-Monkey-Konfiguration (legt sie bei Bedarf an,
/// sichert das Original einmalig als .bak). Liefert immer eine Meldung, auch bei Fehlern.
pub async fn configure_nzb_monkey(config_path: &Path, opts: &NzbMonkeyOptions) -> String {
    configure_inner(config_path, opts)
        .await
        .unwrap_or_else(|e| format!("NZB-Monkey-Konfiguration fehlgeschlagen: {e}"))
}

// ---------------------------------------------------------------- Mitgelieferter NZB-Monkey (Windows-Installer)

/// Pfade des mitgelieferten NZB-Monkey unter `<Programmordner>/nzbmonkey`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BundledNzbMonkey {
    pub exe: PathBuf,
    pub config: PathBuf,
    pub template: PathBuf,
}

/// Pfade des mitgelieferten NZB-Monkey (ob sie existieren, prüft [`ensure_bundled_nzb_monkey`]).
pub fn bundled_nzb_monkey(install_root: &Path) -> BundledNzbMonkey {
    let dir = install_root.join("nzbmonkey");
    let exe = dir.join(if cfg!(windows) { "nzb-monkey-go.exe" } else { "nzb-monkey-go" });
    BundledNzbMonkey { exe, config: dir.join("config.txt"), template: dir.join("config.default.txt") }
}

/// Ergebnis von [`ensure_bundled_nzb_monkey`].
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum BundledStatus {
    /// kein NZB-Monkey dabei
    Missing,
    /// schon richtig eingerichtet
    Same,
    /// config.txt geschrieben
    Updated,
}

impl BundledStatus {
    /// Text wie in der TS-Ausgabe ('missing' | 'same' | 'updated').
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Missing => "missing",
            Self::Same => "same",
            Self::Updated => "updated",
        }
    }
}

/// Richtet den mitgelieferten NZB-Monkey so ein, dass er NZBs über die SABnzbd-kompatible API an NeoBinz schickt.
/// Legt config.txt aus der Vorlage an, falls sie fehlt; eigene Änderungen des Nutzers bleiben erhalten.
pub async fn ensure_bundled_nzb_monkey(install_root: &Path, opts: &NzbMonkeyOptions) -> Result<BundledStatus, crate::Error> {
    let b = bundled_nzb_monkey(install_root);
    if !is_file(&b.exe).await {
        return Ok(BundledStatus::Missing);
    }
    let text = match read_text(&b.config).await {
        Ok(t) => t,
        Err(_) => {
            if is_file(&b.template).await {
                read_text(&b.template).await?
            } else {
                String::new()
            }
        }
    };
    let next = apply_nzb_monkey_config(&text, opts, native_eol());
    if is_file(&b.config).await && next == text {
        return Ok(BundledStatus::Same);
    }
    tokio::fs::write(&b.config, next).await?;
    Ok(BundledStatus::Updated)
}
