//! Übernahme von Einstellungen aus einer vorhandenen Alt.Binz-Installation (Windows).
//! Liest %LOCALAPPDATA%\Alt.Binz\misc\config.abz (INI) und servers.abz (Binärliste).
//! Passwörter werden bewusst NICHT übernommen (in Alt.Binz verschlüsselt gespeichert) –
//! der Nutzer trägt sie in NeoBinz selbst ein.
use crate::Error;
use nb_core::config::normalize_server;
use nb_core::Config;
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::LazyLock;

/// Ordner der Alt.Binz-Einstellungen aus den Prozess-Umgebungsvariablen.
pub fn alt_binz_dir() -> PathBuf {
    alt_binz_dir_from(std::env::var("LOCALAPPDATA").ok().as_deref())
}

/// Ordner der Alt.Binz-Einstellungen bei gegebenem LOCALAPPDATA (leer/None = ~/AppData/Local).
pub fn alt_binz_dir_from(local_app_data: Option<&str>) -> PathBuf {
    let base = match local_app_data.filter(|s| !s.is_empty()) {
        Some(l) => PathBuf::from(l),
        None => nb_core::config::home().join("AppData").join("Local"),
    };
    base.join("Alt.Binz").join("misc")
}

/// Gelesene INI-Datei: Abschnitte in Dateireihenfolge (Schlüssel vor dem ersten Abschnitt unter "").
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Ini {
    pub sections: Vec<(String, HashMap<String, String>)>,
}

impl Ini {
    /// Abschnitt nach Namen (Groß/klein wird beachtet, wie in altbinz-import.ts).
    pub fn section(&self, name: &str) -> Option<&HashMap<String, String>> {
        self.sections.iter().find(|(n, _)| n == name).map(|(_, m)| m)
    }
    /// Wert eines Schlüssels in einem Abschnitt (roh, nicht getrimmt).
    pub fn get(&self, section: &str, key: &str) -> Option<&str> {
        self.section(section).and_then(|m| m.get(key)).map(String::as_str)
    }
    /// Erster Abschnitt, der den Schlüssel enthält (Wert getrimmt), sonst "".
    pub fn find_any(&self, key: &str) -> String {
        self.sections.iter().find_map(|(_, m)| m.get(key)).map(|v| v.trim().to_string()).unwrap_or_default()
    }
}

/// INI-Parser wie in altbinz-import.ts (`;` = Kommentar, Werte ungetrimmt hinter dem ersten `=`).
pub fn parse_ini(text: &str) -> Ini {
    let mut ini = Ini { sections: vec![(String::new(), HashMap::new())] };
    let mut cur = 0usize;
    for raw in text.split('\n') {
        let raw = raw.strip_suffix('\r').unwrap_or(raw);
        let line = raw.trim();
        if line.is_empty() || line.starts_with(';') {
            continue;
        }
        if line.len() >= 3 && line.starts_with('[') && line.ends_with(']') {
            let name = &line[1..line.len() - 1];
            cur = match ini.sections.iter().position(|(n, _)| n == name) {
                Some(i) => i,
                None => {
                    ini.sections.push((name.to_string(), HashMap::new()));
                    ini.sections.len() - 1
                }
            };
            continue;
        }
        if let Some(i) = line.find('=').filter(|&i| i > 0) {
            ini.sections[cur].1.insert(line[..i].trim().to_string(), line[i + 1..].to_string());
        }
    }
    ini
}

/// Ein Server aus servers.abz (ohne Passwort).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AltBinzServer {
    pub name: String,
    pub host: String,
    pub port: u16,
    pub connections: u32,
    pub username: String,
}

fn latin1(b: &[u8]) -> String {
    b.iter().map(|&c| c as char).collect()
}

static HOST_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[A-Za-z0-9.-]+\.[A-Za-z]{2,}$").expect("Regex"));

/// servers.abz: "Ver" + u8 Version + u32 Anzahl, danach je Server längenpräfixierte Strings
/// (u32 LE): Name, Host, Port, Verbindungen, [1 Byte], Benutzer, Passwort, [12 Byte].
/// Das Format ist nicht dokumentiert; der Parser sucht tolerant nach dieser Folge
/// und verwirft alles, was nicht plausibel ist. Das Passwortfeld wird übersprungen.
pub fn parse_servers_abz(buf: &[u8]) -> Vec<AltBinzServer> {
    let str_at = |pos: usize, max: usize| -> Option<(String, usize)> {
        let lenb = buf.get(pos..pos.checked_add(4)?)?;
        let len = u32::from_le_bytes([lenb[0], lenb[1], lenb[2], lenb[3]]) as usize;
        if len > max {
            return None;
        }
        let end = pos.checked_add(4)?.checked_add(len)?;
        let s = buf.get(pos + 4..end)?;
        Some((latin1(s), end))
    };
    let digits = |s: &str, min: usize, max: usize| (min..=max).contains(&s.len()) && s.bytes().all(|b| b.is_ascii_digit());
    let mut res = Vec::new();
    let mut p = 0usize;
    while p + 8 < buf.len() {
        let next = (|| {
            let (name, n1) = str_at(p, 100)?;
            if name.is_empty() || !name.chars().all(|c| matches!(c, '\u{20}'..='\u{7e}' | '\u{a0}'..='\u{ff}')) {
                return None;
            }
            let (host, n2) = str_at(n1, 255)?;
            if !HOST_RE.is_match(&host) {
                return None;
            }
            let (port, n3) = str_at(n2, 5)?;
            if !digits(&port, 2, 5) {
                return None;
            }
            let (conns, n4) = str_at(n3, 3)?;
            if !digits(&conns, 1, 3) {
                return None;
            }
            let (user, n5) = str_at(n4 + 1, 255)?;
            let pass_end = str_at(n5, 1024).map(|(_, e)| e);
            Some((
                AltBinzServer {
                    name: name.trim().to_string(),
                    host: host.to_lowercase(),
                    port: port.parse::<u32>().ok()?.min(u16::MAX as u32) as u16,
                    connections: conns.parse().ok()?,
                    username: user.trim().to_string(),
                },
                pass_end.unwrap_or(n5),
            ))
        })();
        match next {
            Some((srv, end)) => {
                res.push(srv);
                p = end;
            }
            None => p += 1,
        }
    }
    res
}

/// Ergebnis des Imports: zusammengeführte Konfiguration und deutsche Zusammenfassung.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportResult {
    pub config: Config,
    pub summary: Vec<String>,
    pub found: bool,
}

async fn exists(p: &Path) -> bool {
    tokio::fs::try_exists(p).await.unwrap_or(false)
}

fn an_aus(b: bool) -> &'static str {
    if b { "an" } else { "aus" }
}

/// Übernimmt Alt.Binz-Einstellungen aus `dir` in eine Kopie von `base`. Vorhandene Server (gleicher Host) bleiben.
pub async fn import_alt_binz(base: &Config, dir: &Path) -> Result<ImportResult, Error> {
    let cfg_path = dir.join("config.abz");
    let srv_path = dir.join("servers.abz");
    let mut summary: Vec<String> = vec![];
    let (has_cfg, has_srv) = (exists(&cfg_path).await, exists(&srv_path).await);
    if !has_cfg && !has_srv {
        return Ok(ImportResult {
            config: base.clone(),
            summary: vec!["Keine Alt.Binz-Einstellungen gefunden.".into()],
            found: false,
        });
    }
    let mut c = base.clone();

    if has_cfg {
        let ini = parse_ini(&latin1(&tokio::fs::read(&cfg_path).await?));
        let get = |sec: &str, key: &str| ini.get(sec, key).map(|v| v.trim().to_string()).unwrap_or_default();
        let flag = |sec: &str, key: &str, def: bool| {
            let v = get(sec, key);
            if v.is_empty() { def } else { v == "1" }
        };
        let or = |a: String, b: &dyn Fn() -> String| if a.is_empty() { b() } else { a };
        let dl = or(or(get("Basic", "DownloadDir"), &|| get("Main", "DownloadDir")), &|| ini.find_any("DownloadDir"));
        let unrar_to = ini.find_any("UnrarDifferentDir");
        let unrar_different = ini.find_any("UnrarToDifferentDir") == "1";
        if !dl.is_empty() {
            c.download_dir = dl.clone();
            summary.push(format!("Download-Ordner: {dl}"));
        }
        let complete = if unrar_different && !unrar_to.is_empty() { unrar_to } else { dl };
        if !complete.is_empty() {
            c.complete_dir = complete.clone();
            summary.push(format!("Fertig-/Entpackordner: {complete}"));
        }
        if ini.find_any("MonitorFolderForNZBfiles") == "1" {
            let nzb_dir = or(get("Basic", "NZBDir"), &|| ini.find_any("NZBDir"));
            if !nzb_dir.is_empty() {
                c.watch_dir = nzb_dir.clone();
                summary.push(format!("Überwachter NZB-Ordner: {nzb_dir}"));
            }
        }
        c.post.par2 = flag("PAR2", "PAR2checking", true) || flag("PAR2", "PAR2Repairing", true);
        c.post.extract = ini.find_any("AutoUnrar") != "0";
        c.post.delete_archives = ini.find_any("DeleteUnraredFiles") != "0";
        c.post.delete_par2 = flag("PAR2", "CleanupAfterPAR2Repairing", true);
        c.post.strip_root_folder = ini.find_any("RemoveLevel1Dir") == "1";
        let on_done = ini.find_any("OnFinishedDownload");
        if !on_done.is_empty() {
            c.post.script = on_done;
        }
        summary.push(format!(
            "Nachbearbeitung: par2 {}, Entpacken {}, Archive löschen {}, Wurzelordner entfernen {}",
            an_aus(c.post.par2),
            an_aus(c.post.extract),
            an_aus(c.post.delete_archives),
            an_aus(c.post.strip_root_folder)
        ));
    }

    if has_srv {
        let servers = parse_servers_abz(&tokio::fs::read(&srv_path).await?);
        for s in servers {
            if c.servers.iter().any(|x| x.host.to_lowercase() == s.host) {
                summary.push(format!("Server {} ({}) ist schon eingetragen – übersprungen", s.name, s.host));
                continue;
            }
            let ssl = matches!(s.port, 563 | 443 | 663);
            let conns = if s.connections == 0 { 10 } else { s.connections }.clamp(1, 100);
            let srv = normalize_server(&json!({
                "name": s.name, "host": s.host, "port": s.port, "ssl": ssl, "username": s.username, "password": "",
                "connections": conns, "priority": 0, "enabled": true,
            }));
            summary.push(format!(
                "Server übernommen: {} ({}:{}{}, {} Verbindungen) – Passwort bitte selbst eintragen",
                s.name,
                s.host,
                s.port,
                if ssl { ", SSL" } else { "" },
                srv.connections
            ));
            c.servers.push(srv);
        }
    }
    Ok(ImportResult { config: c, summary, found: true })
}
