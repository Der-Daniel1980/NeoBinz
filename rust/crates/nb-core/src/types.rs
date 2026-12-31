//! Gemeinsame Typen. Feldnamen werden als camelCase (de)serialisiert, damit
//! config.json, queue.json und die HTTP-API mit der Node-Ausgabe kompatibel bleiben.
use serde::{Deserialize, Serialize};

// ---------- NZB ----------
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NzbSegment {
    /// 1-basiert
    pub number: u32,
    /// laut NZB (kodierte Größe)
    pub bytes: u64,
    /// OHNE spitze Klammern
    pub message_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NzbFile {
    pub subject: String,
    pub poster: String,
    /// Unix-Sekunden
    pub date: i64,
    pub groups: Vec<String>,
    /// nach number sortiert, Duplikate entfernt
    pub segments: Vec<NzbSegment>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct NzbDocument {
    /// z. B. title, password, category, tag (Reihenfolge wie in der Datei)
    pub meta: Vec<(String, Vec<String>)>,
    pub files: Vec<NzbFile>,
}

impl NzbDocument {
    pub fn meta_first(&self, key: &str) -> Option<&str> {
        self.meta
            .iter()
            .find(|(k, _)| k.eq_ignore_ascii_case(key))
            .and_then(|(_, v)| v.first())
            .map(String::as_str)
    }
}

// ---------- Konfiguration ----------
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ServerConfig {
    pub id: String,
    pub name: String,
    pub host: String,
    /// 563 für SSL, 119 sonst
    pub port: u16,
    pub ssl: bool,
    /// TLS-Zertifikat prüfen (Standard true)
    pub reject_unauthorized: bool,
    pub username: String,
    pub password: String,
    pub connections: u32,
    /// 0 = Hauptserver, >0 = Backup (nur bei fehlenden Artikeln)
    pub priority: u32,
    pub enabled: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PostConfig {
    pub par2: bool,
    pub extract: bool,
    pub delete_archives: bool,
    pub delete_par2: bool,
    /// nach Erfolg alle Reste im Download-Ordner löschen (auch frühere Versuche)
    #[serde(default)]
    pub cleanup_all: bool,
    pub strip_root_folder: bool,
    /// optionaler Befehl nach Abschluss; {dir} {name} {status}
    pub script: String,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolPaths {
    /// leer = automatisch suchen
    pub par2: String,
    pub seven_zip: String,
    pub unrar: String,
}

fn yes() -> bool {
    true
}
fn default_theme() -> String {
    "auto".into()
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UiConfig {
    /// "de" | "en"
    pub language: String,
    /// "auto" (wie das System) | "light" | "dark"
    #[serde(default = "default_theme")]
    pub theme: String,
    pub host: String,
    pub port: u16,
    /// für die SABnzbd-kompatible API (NZB-Monkey)
    pub api_key: String,
    pub open_window: bool,
    /// neue Versionen selbst laden und einspielen
    #[serde(default = "yes")]
    pub auto_update: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IndexerConfig {
    pub id: String,
    pub name: String,
    /// "treasuremaps" | "newznab"
    #[serde(rename = "type")]
    pub kind: String,
    pub url: String,
    pub api_key: String,
    pub enabled: bool,
}

/// Quellen für die Suche zu nzblnk:-Links
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NzblnkConfig {
    pub nzbindex: bool,
    pub nzbking: bool,
    pub binsearch: bool,
    /// Direktsuche auf dem eigenen Usenet-Server, wenn die Suchseiten nichts finden
    pub direct: bool,
}

impl Default for NzblnkConfig {
    fn default() -> Self {
        Self { nzbindex: true, nzbking: true, binsearch: true, direct: true }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Config {
    pub servers: Vec<ServerConfig>,
    pub indexers: Vec<IndexerConfig>,
    /// temporäre Daten
    pub download_dir: String,
    /// fertige Downloads
    pub complete_dir: String,
    /// leer = aus
    pub watch_dir: String,
    /// 0 = unbegrenzt
    pub speed_limit_bps: u64,
    #[serde(rename = "minFreeSpaceMB")]
    pub min_free_space_mb: u64,
    pub post: PostConfig,
    pub tools: ToolPaths,
    #[serde(default)]
    pub nzblnk: NzblnkConfig,
    pub ui: UiConfig,
}

// ---------- Nachbearbeitung ----------
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PostJob {
    pub id: String,
    /// Jobname (Ordnername)
    pub name: String,
    /// Ordner mit den heruntergeladenen Dateien
    pub dir: String,
    /// Zielordner für entpackte Dateien
    pub target_dir: String,
    pub password: Option<String>,
    /// Dateien, deren vollständige MD5 schon gegen den par2-Index geprüft wurde
    #[serde(default)]
    pub verified_files: Vec<String>,
    /// Dateien konnten nicht fertiggestellt werden (z. B. vom Virenscanner gesperrt): Download-Ordner
    /// samt par2-Dateien und Archiven bleibt erhalten, auch bei „alles aufräumen“.
    #[serde(default)]
    pub unfinished_files: bool,
    /// Es fehlen Artikel bzw. es gab CRC-Fehler: Quellen bleiben erhalten, wenn par2 das Ergebnis nicht bestätigt.
    #[serde(default)]
    pub missing_articles: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum PostStage {
    Deobfuscate,
    Verify,
    Repair,
    Extract,
    Cleanup,
    Script,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Renamed {
    pub from: String,
    pub to: String,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PostResult {
    pub ok: bool,
    /// kurze, lesbare Zusammenfassung (deutsch)
    pub message: String,
    pub final_dir: String,
    pub renamed: Vec<Renamed>,
    pub repaired: bool,
    /// par2 hat alles bestätigt (geprüft ok, erfolgreich repariert oder alle Dateien per MD5 bestätigt)
    #[serde(default)]
    pub par2_verified: bool,
    /// Archive, die entpackt wurden
    pub extracted: Vec<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FoundTools {
    pub par2: Option<String>,
    pub seven_zip: Option<String>,
    pub unrar: Option<String>,
}
