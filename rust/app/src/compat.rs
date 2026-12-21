//! Anpassungsschicht: verbindet Download-Steuerung und HTTP-Server mit den Fach-Crates
//! (nb-nzb, nb-nntp, nb-par2, nb-post, nb-indexer, nb-integration).
use crate::engine::{AppError, WorkErr};
use nb_core::{Config, FoundTools, IndexerConfig, NzbDocument, PostConfig, PostJob, PostResult, PostStage, ServerConfig, ToolPaths};
use std::path::{Path, PathBuf};
use std::sync::Arc;

pub use nb_nzb::YencPart;
pub use nb_par2::Par2FileEntry;
pub use nb_post::diskspace::{SpaceJob, SpaceVerdict, VolumeInfo};

pub type LogFn = Arc<dyn Fn(String) + Send + Sync>;
pub type StageFn = Arc<dyn Fn(PostStage) + Send + Sync>;
pub type ProgressFn = Arc<dyn Fn(Option<f64>, Option<String>) + Send + Sync>;

// ------------------------------------------------------------------ NZB / yEnc
pub fn filename_from_subject(subject: &str) -> Option<String> {
    nb_nzb::filename_from_subject(subject)
}
pub fn parse_nzb(xml: &str) -> Result<NzbDocument, String> {
    nb_nzb::parse_nzb(xml).map_err(|e| e.to_string())
}
pub fn serialize_nzb(doc: &NzbDocument) -> String {
    nb_nzb::serialize_nzb(doc)
}
pub fn decode_yenc(body: &[u8]) -> Result<YencPart, String> {
    nb_nzb::decode_yenc(body).map_err(|e| e.to_string())
}

// ------------------------------------------------------------------ NNTP
/// Eine Verbindung eines Download-Arbeiters.
pub struct Conn(nb_nntp::NntpConnection);

fn work_err(e: nb_nntp::Error) -> WorkErr {
    if e.is_not_found() {
        return WorkErr::NotFound;
    }
    if e.is_invalid_message_id() {
        return WorkErr::BadId { msg: e.to_string() };
    }
    if e.is_article_error() {
        return WorkErr::Article { msg: e.to_string() };
    }
    let code = e.code();
    WorkErr::Conn { msg: e.to_string(), code: (code != 0).then_some(code), limit: e.is_limit(), rejected: e.is_rejected() }
}

impl Conn {
    pub async fn connect(srv: &ServerConfig, timeout_ms: u64) -> Result<Conn, WorkErr> {
        nb_nntp::NntpConnection::open(nb_nntp::NntpOptions::from_server(srv, Some(timeout_ms))).await.map(Conn).map_err(work_err)
    }
    pub fn connected(&self) -> bool {
        self.0.connected()
    }
    pub async fn body(&self, message_id: &str) -> Result<Vec<u8>, WorkErr> {
        self.0.body(message_id).await.map_err(work_err)
    }
    pub async fn quit(&self) {
        self.0.quit().await
    }
}

pub async fn test_server(s: &ServerConfig) -> nb_nntp::TestServerResult {
    nb_nntp::test_server(nb_nntp::NntpOptions::from_server(s, Some(15_000))).await
}

// ------------------------------------------------------------------ par2
pub fn is_par2_file(p: &Path) -> bool {
    nb_par2::is_par2_file(p)
}
pub fn parse_par2_file(p: &Path) -> Result<Vec<Par2FileEntry>, String> {
    nb_par2::parse_par2_file(p).map(|i| i.info.files).map_err(|e| e.to_string())
}
pub fn md5_first_16k(p: &Path) -> Result<(String, u64), String> {
    nb_par2::md5_first_16k(p).map(|h| (h.md5, h.size)).map_err(|e| e.to_string())
}

// ------------------------------------------------------------------ Speicher / Werkzeuge
pub fn volume_info(dir: &Path) -> Option<VolumeInfo> {
    nb_post::diskspace::volume_info(dir)
}
pub fn looks_like_archive(name: Option<&str>) -> bool {
    nb_post::diskspace::looks_like_archive(name)
}

/// Urteil der Speicherprüfung, wie die Engine es braucht.
pub struct Verdict {
    pub id: String,
    pub block: bool,
    pub need: u64,
    pub free: u64,
    pub where_download: bool,
    pub extract_only: bool,
}

#[allow(clippy::too_many_arguments)]
pub fn plan_space(jobs: Vec<SpaceJob>, free_download: u64, free_complete: u64, same_volume: bool, reserve: u64, extract: bool, delete_archives: bool) -> Vec<Verdict> {
    let inp = nb_post::diskspace::SpaceInput { jobs, free_download, free_complete, same_volume, reserve, extract, delete_archives };
    nb_post::diskspace::plan_space(&inp)
        .into_iter()
        .map(|v: SpaceVerdict| Verdict {
            id: v.id,
            block: v.block,
            need: v.need,
            free: v.free,
            where_download: v.r#where == nb_post::diskspace::SpaceWhere::Download,
            extract_only: v.extract_only,
        })
        .collect()
}

pub async fn find_tools(paths: &ToolPaths, app_dir: &Path) -> FoundTools {
    let (p, a) = (paths.clone(), app_dir.to_path_buf());
    tokio::task::spawn_blocking(move || nb_post::find_tools(&p, &a)).await.unwrap_or_default()
}

pub async fn run_post_process(job: PostJob, post: &PostConfig, tools: &FoundTools, log: LogFn, stage: StageFn, progress: ProgressFn) -> Result<PostResult, String> {
    let hooks = nb_post::PostHooks::new()
        .on_log(move |m: &str| log(m.to_string()))
        .on_stage(move |s| stage(s))
        .on_progress(move |p: nb_post::PostProgress| progress(p.percent, (!p.detail.is_empty()).then_some(p.detail)));
    Ok(nb_post::run_post_process(&job, post, tools, hooks).await)
}

// ------------------------------------------------------------------ Indexer
pub use nb_indexer::SearchQuery;

fn ix_err(e: nb_indexer::IndexerError) -> AppError {
    AppError::new(if e.status == 400 { 400 } else { 502 }, e.message)
}

pub async fn search_indexers(list: &[IndexerConfig], q: &SearchQuery, only: Option<&str>) -> Result<nb_indexer::SearchResult, AppError> {
    nb_indexer::search_indexers(list, q, only).await.map_err(ix_err)
}

/// Download-Links aus den Treffern nehmen (sie enthalten meist den API-Schlüssel) und merken.
pub fn take_download_links(r: &mut nb_indexer::SearchResult, mut remember: impl FnMut(String, String)) {
    for it in &mut r.items {
        if let Some(l) = it.download_url.take() {
            remember(format!("{}|{}", it.indexer_id, it.guid), l);
        }
    }
}

pub async fn fetch_nzb(ix: &IndexerConfig, guid: &str, link: Option<&str>) -> Result<String, String> {
    nb_indexer::fetch_nzb(ix, guid, link).await.map_err(|e| e.message)
}
pub async fn test_indexer(ix: &IndexerConfig) -> nb_indexer::TestResult {
    nb_indexer::test_indexer(ix).await
}
pub async fn indexer_categories(ix: &IndexerConfig) -> Result<Vec<nb_indexer::Category>, String> {
    nb_indexer::indexer_categories(ix).await.map_err(|e| e.message)
}

// ------------------------------------------------------------------ Integration
fn launcher(exe: &Path) -> nb_integration::Launcher {
    nb_integration::Launcher { command: exe.to_string_lossy().into_owned(), args: vec![] }
}

pub async fn register_nzb_handler(exe: &Path) -> Result<String, String> {
    let msg = nb_integration::register_nzb_handler(&launcher(exe), &nb_integration::IntegrationEnv::default()).await;
    if msg.contains("fehlgeschlagen") { Err(msg) } else { Ok(msg) }
}

pub async fn find_nzbmonkey_config() -> Option<PathBuf> {
    nb_integration::find_nzb_monkey_config(&nb_integration::IntegrationEnv::default()).await
}

pub fn bundled_nzbmonkey_config(app_dir: &Path) -> Option<PathBuf> {
    let b = nb_integration::bundled_nzb_monkey(app_dir);
    b.exe.is_file().then_some(b.config)
}

fn monkey_opts(host: &str, port: u16, api_key: &str) -> nb_integration::NzbMonkeyOptions {
    nb_integration::NzbMonkeyOptions { host: host.to_string(), port, api_key: api_key.to_string() }
}

pub async fn configure_nzbmonkey(path: &Path, host: &str, port: u16, api_key: &str) -> Result<String, String> {
    Ok(nb_integration::configure_nzb_monkey(path, &monkey_opts(host, port, api_key)).await)
}

pub async fn ensure_bundled_nzbmonkey(app_dir: &Path, host: &str, port: u16, api_key: &str) -> Result<&'static str, String> {
    nb_integration::ensure_bundled_nzb_monkey(app_dir, &monkey_opts(host, port, api_key)).await.map(|s| s.as_str()).map_err(|e| e.to_string())
}

pub struct Import {
    pub found: bool,
    pub config: Config,
    pub summary: Vec<String>,
}

pub async fn import_altbinz(base: &Config) -> Import {
    match nb_integration::import_alt_binz(base, &nb_integration::alt_binz_dir()).await {
        Ok(r) => Import { found: r.found, config: r.config, summary: r.summary },
        Err(e) => Import { found: false, config: base.clone(), summary: vec![format!("Alt.Binz-Import fehlgeschlagen: {e}")] },
    }
}
