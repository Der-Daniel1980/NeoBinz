//! Systemintegration: .nzb-Dateien und nzblnk:-Links NeoBinz zuordnen (Windows-Registry / Linux-Desktop).
use serde::{Deserialize, Serialize};
use std::future::Future;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::sync::Arc;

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

/// Befehlszeile für nzblnk:-Links.
fn windows_link_command_line(l: &Launcher) -> String {
    let parts: Vec<String> = std::iter::once(&l.command).chain(&l.args).map(|s| win_quote(s)).collect();
    format!("{} --nzblnk \"%1\"", parts.join(" "))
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
        v(&["add", &format!("{base}\\nzblnk"), "/ve", "/d", "URL:NZB-Link (NeoBinz)", "/f"]),
        v(&["add", &format!("{base}\\nzblnk"), "/v", "URL Protocol", "/d", "", "/f"]),
        v(&["add", &format!("{base}\\nzblnk\\DefaultIcon"), "/ve", "/d", &format!("{},0", l.command), "/f"]),
        v(&["add", &format!("{base}\\nzblnk\\shell\\open\\command"), "/ve", "/d", &windows_link_command_line(l), "/f"]),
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

/// Inhalt von `neobinz-nzblnk.desktop`: nur für nzblnk:-Links, erscheint nicht im Anwendungsmenü.
pub fn build_link_desktop_file(l: &Launcher) -> String {
    let parts: Vec<String> = std::iter::once(&l.command).chain(&l.args).map(|s| desktop_quote(s)).collect();
    [
        "[Desktop Entry]",
        "Type=Application",
        "Name=NeoBinz (NZB-Links)",
        &format!("Exec={} --nzblnk %u", parts.join(" ")),
        "Terminal=false",
        "NoDisplay=true",
        "MimeType=x-scheme-handler/nzblnk;",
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
    write_executable(&apps_dir.join("neobinz-nzblnk.desktop"), &build_link_desktop_file(launcher)).await?;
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
    let links = env
        .run("xdg-mime", &["default".into(), "neobinz-nzblnk.desktop".into(), "x-scheme-handler/nzblnk".into()])
        .await;
    if xdg.code != Some(0) || links.code != Some(0) {
        return Ok(format!(
            "Desktop-Eintrag geschrieben ({}), aber xdg-mime fehlt oder schlug fehl. Installiere „xdg-utils“ und wiederhole den Vorgang, oder wähle NeoBinz beim Öffnen einer .nzb-Datei manuell.",
            desktop.display()
        ));
    }
    let hint = if notes.is_empty() { String::new() } else { format!(" Hinweis: {}.", notes.join(", ")) };
    Ok(format!("NZB-Dateien und NZB-Links werden jetzt mit NeoBinz geöffnet.{hint}"))
}

/// Ordnet .nzb-Dateien und nzblnk:-Links NeoBinz zu (Windows: HKCU per reg.exe; Linux: Desktop-Datei + xdg-mime).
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
            "NZB-Dateien und NZB-Links werden jetzt mit NeoBinz geöffnet (Windows-Registrierung für den aktuellen Benutzer). Falls Windows weiterhin ein anderes Programm nutzt: Rechtsklick auf eine .nzb-Datei → „Öffnen mit“ → NeoBinz → „Immer“.".into()
        }
        "linux" => register_linux(launcher, env).await.unwrap_or_else(|e| format!("Dateizuordnung fehlgeschlagen: {e}")),
        other => format!("Automatische Dateizuordnung wird auf diesem System ({other}) nicht unterstützt."),
    }
}

