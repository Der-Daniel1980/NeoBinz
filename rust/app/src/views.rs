//! Ansichten für Oberfläche/API (JSON camelCase, wie die Node-Ausgabe).
use nb_core::FoundTools;
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum JobStatus {
    Queued,
    Downloading,
    Paused,
    Verifying,
    Repairing,
    Extracting,
    Postprocessing,
    Done,
    Failed,
}

impl JobStatus {
    pub fn is_post(self) -> bool {
        matches!(self, Self::Verifying | Self::Repairing | Self::Extracting | Self::Postprocessing)
    }
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Queued => "queued",
            Self::Downloading => "downloading",
            Self::Paused => "paused",
            Self::Verifying => "verifying",
            Self::Repairing => "repairing",
            Self::Extracting => "extracting",
            Self::Postprocessing => "postprocessing",
            Self::Done => "done",
            Self::Failed => "failed",
        }
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileView {
    pub name: String,
    pub total_bytes: u64,
    pub done_bytes: u64,
    pub segments_total: usize,
    pub segments_done: usize,
    pub segments_failed: usize,
    pub is_par2: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct JobView {
    pub id: String,
    pub name: String,
    pub status: JobStatus,
    pub total_bytes: u64,
    pub done_bytes: u64,
    pub failed_bytes: u64,
    pub progress: f64,
    pub speed_bps: u64,
    pub eta_sec: Option<u64>,
    pub password: Option<String>,
    pub category: Option<String>,
    pub added: i64,
    pub message: Option<String>,
    pub post_progress: Option<f64>,
    pub post_detail: Option<String>,
    pub space_note: Option<String>,
    pub space_blocked: bool,
    pub files: Vec<FileView>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HistoryView {
    pub id: String,
    pub name: String,
    /// "done" | "failed"
    pub status: String,
    #[serde(default)]
    pub size_bytes: u64,
    #[serde(default)]
    pub completed_at: i64,
    #[serde(default)]
    pub duration_sec: i64,
    #[serde(default)]
    pub path: String,
    #[serde(default)]
    pub message: String,
    #[serde(default)]
    pub log: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ServerView {
    pub id: String,
    pub name: String,
    pub enabled: bool,
    pub active_connections: u32,
    pub errors: u32,
    pub last_error: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StateView {
    pub version: &'static str,
    pub paused: bool,
    pub speed_bps: u64,
    pub speed_limit_bps: u64,
    pub queue_bytes_left: u64,
    pub eta_sec: Option<u64>,
    pub disk_free_bytes: Option<u64>,
    pub queue: Vec<JobView>,
    pub history: Vec<HistoryView>,
    pub servers: Vec<ServerView>,
    pub tools: FoundTools,
}

#[derive(Debug, Clone, Serialize)]
pub struct LogEntry {
    pub time: i64,
    /// "info" | "warn" | "error"
    pub level: &'static str,
    pub msg: String,
}
