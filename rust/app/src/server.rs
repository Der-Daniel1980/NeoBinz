//! HTTP-Server: REST-API für die Oberfläche, Live-Events (SSE), SABnzbd-kompatible API
//! (für NZB-Monkey u. a.) und die eingebetteten UI-Dateien.
use crate::compat;
use crate::transfer;
use crate::engine::{AppError, Engine, Event, VERSION};
use crate::updater::{AfterStop, Updater};
use crate::views::JobStatus;
use axum::body::{Body, Bytes};
use axum::http::{HeaderMap, HeaderValue, Method, StatusCode};
use axum::response::sse::{Event as SseEvent, KeepAlive, Sse};
use axum::response::{IntoResponse, Response};
use futures_util::stream::{self, Stream};
use include_dir::{include_dir, Dir};
use nb_core::config::{normalize_config, normalize_indexer, normalize_server, save_config};
use nb_core::Config;
use serde_json::{json, Value};
use std::collections::{HashMap, VecDeque};
use std::convert::Infallible;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::sync::broadcast;

static UI: Dir<'_> = include_dir!("$CARGO_MANIFEST_DIR/../../ui");
const MAX_BODY: usize = 200 * 1024 * 1024;
/// Passwörter und API-Schlüssel gehen nur maskiert an die Oberfläche.
pub const SECRET_MASK: &str = "\u{2022}\u{2022}\u{2022}\u{2022}\u{2022}\u{2022}\u{2022}\u{2022}";

pub struct Ctx {
    pub engine: Engine,
    /// Pfad des Programms (für Dateizuordnung, MCP-Befehl)
    pub exe: PathBuf,
    pub ui_tx: broadcast::Sender<(String, String)>,
    pub app_windows: AtomicUsize,
    pub shutdown: tokio::sync::Notify,
    /// Suchen zu nzblnk:-Links
    pub links: crate::nzblnk::Links,
    pub updater: Arc<Updater>,
    grab_links: Mutex<(HashMap<String, String>, VecDeque<String>)>,
    cfg_lock: tokio::sync::Mutex<()>,
}

impl Ctx {
    pub fn new(engine: Engine, exe: PathBuf, updater: Arc<Updater>) -> Arc<Self> {
        let (ui_tx, _) = broadcast::channel(256);
        Arc::new(Self {
            updater,
            engine,
            exe,
            links: crate::nzblnk::Links::default(),
            ui_tx,
            app_windows: AtomicUsize::new(0),
            shutdown: tokio::sync::Notify::new(),
            grab_links: Mutex::new((HashMap::new(), VecDeque::new())),
            cfg_lock: tokio::sync::Mutex::new(()),
        })
    }

    pub fn broadcast(&self, event: &str, data: &Value) {
        let _ = self.ui_tx.send((event.to_string(), data.to_string()));
    }

    /// Läuft gerade ein Download, eine Nachbearbeitung oder eine Suche? Dann wird nichts eingespielt.
    pub fn busy(&self) -> bool {
        let st = self.engine.state();
        st.servers.iter().any(|s| s.active_connections > 0 && !st.paused)
            || st.queue.iter().any(|j| j.status.is_post() || (!st.paused && !j.space_blocked && matches!(j.status, JobStatus::Queued | JobStatus::Downloading)))
            || self.links.searching()
    }

    /// Beendet das Programm, sobald die laufende Antwort verschickt ist.
    fn stop_soon(self: &Arc<Self>) {
        let c = self.clone();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(200)).await;
            c.shutdown.notify_waiters();
            c.shutdown.notify_one();
        });
    }

    fn remember_grab_link(&self, key: String, link: String) {
        let mut g = self.grab_links.lock().unwrap();
        if g.0.insert(key.clone(), link).is_none() {
            g.1.push_back(key);
        }
        while g.1.len() > 5000 {
            if let Some(k) = g.1.pop_front() {
                g.0.remove(&k);
            }
        }
    }

    /// Neue Konfiguration speichern und übernehmen.
    pub async fn set_config(&self, c: Config) -> Result<(), AppError> {
        self.update_config(|_| Ok(c)).await.map(|_| ())
    }

    /// Liest die aktuelle Konfiguration unter der Sperre, ändert sie, speichert und übernimmt sie –
    /// so überschreibt keine gleichzeitige Änderung die andere.
    pub async fn update_config(&self, f: impl FnOnce(&Config) -> Result<Config, AppError>) -> Result<Config, AppError> {
        let _g = self.cfg_lock.lock().await;
        let c = f(&self.engine.config())?;
        save_config(&c).map_err(|e| AppError::internal(format!("Speichern fehlgeschlagen: {e}")))?;
        self.engine.apply_config(c.clone()).await;
        Ok(c)
    }
}

fn mask_config(c: &Config) -> Value {
    let mut v = serde_json::to_value(c).unwrap_or(Value::Null);
    if let Some(list) = v.get_mut("servers").and_then(Value::as_array_mut) {
        for x in list {
            let has = x.get("password").and_then(Value::as_str).is_some_and(|p| !p.is_empty());
            x["password"] = json!(if has { SECRET_MASK } else { "" });
        }
    }
    if let Some(list) = v.get_mut("indexers").and_then(Value::as_array_mut) {
        for x in list {
            let has = x.get("apiKey").and_then(Value::as_str).is_some_and(|p| !p.is_empty());
            x["apiKey"] = json!(if has { SECRET_MASK } else { "" });
        }
    }
    v
}

fn unmask_server(x: &mut Value, cur: &Config) {
    if x.get("password").and_then(Value::as_str) == Some(SECRET_MASK) {
        let id = x.get("id").and_then(Value::as_str).unwrap_or("");
        x["password"] = json!(cur.servers.iter().find(|s| s.id == id).map(|s| s.password.clone()).unwrap_or_default());
    }
}
fn unmask_indexer(x: &mut Value, cur: &Config) {
    if x.get("apiKey").and_then(Value::as_str) == Some(SECRET_MASK) {
        let id = x.get("id").and_then(Value::as_str).unwrap_or("");
        x["apiKey"] = json!(cur.indexers.iter().find(|s| s.id == id).map(|s| s.api_key.clone()).unwrap_or_default());
    }
}

fn json_resp(status: u16, v: &Value) -> Response {
    let mut r = Response::new(Body::from(v.to_string()));
    *r.status_mut() = StatusCode::from_u16(status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
    let h = r.headers_mut();
    h.insert("content-type", HeaderValue::from_static("application/json; charset=utf-8"));
    h.insert("cache-control", HeaderValue::from_static("no-store"));
    r
}
fn ok() -> Result<Response, AppError> {
    Ok(json_resp(200, &json!({ "ok": true })))
}
fn send<T: serde::Serialize>(v: &T) -> Result<Response, AppError> {
    Ok(json_resp(200, &serde_json::to_value(v).unwrap_or(Value::Null)))
}

fn read_json(body: &Bytes) -> Result<Value, AppError> {
    if body.is_empty() {
        return Ok(Value::Null);
    }
    serde_json::from_slice(body).map_err(|_| AppError::bad("Ungültiges JSON"))
}

fn query_map(q: Option<&str>) -> HashMap<String, String> {
    let mut m = HashMap::new();
    for (k, v) in url::form_urlencoded::parse(q.unwrap_or("").as_bytes()) {
        m.entry(k.into_owned()).or_insert_with(|| v.into_owned());
    }
    m
}

pub fn host_allowed(host: Option<&str>, cfg: &Config) -> bool {
    let Some(host) = host else { return false };
    let mut h = host.to_lowercase();
    // Port abschneiden (auch bei [::1]:6790)
    if let Some(end) = h.rfind(']') {
        h = h[..=end].to_string();
    } else if h.matches(':').count() == 1 {
        h = h.split(':').next().unwrap_or("").to_string();
    }
    let h = h.trim_start_matches('[').trim_end_matches(']').to_string();
    if h == "localhost" || h == "127.0.0.1" || h == "::1" || h.ends_with(".localhost") {
        return true;
    }
    if cfg.ui.host != "127.0.0.1" && cfg.ui.host != "localhost" {
        // Bei Freigabe im Netzwerk: IP-Adressen und den Rechnernamen erlauben
        let ipv4 = !h.is_empty() && h.bytes().all(|b| b.is_ascii_digit() || b == b'.');
        let ipv6 = !h.is_empty() && h.bytes().all(|b| b.is_ascii_hexdigit() || b == b':');
        return ipv4 || ipv6 || !h.contains('.') || h == cfg.ui.host.to_lowercase();
    }
    false
}

fn safe_equal(a: &str, b: &str) -> bool {
    let (x, y) = (a.as_bytes(), b.as_bytes());
    if x.len() != y.len() {
        return false;
    }
    x.iter().zip(y).fold(0u8, |acc, (p, q)| acc | (p ^ q)) == 0
}

fn is_inside(p: &str, dir: &str) -> bool {
    if p.is_empty() || dir.is_empty() {
        return false;
    }
    let norm = |s: &str| {
        let a = std::path::absolute(s).unwrap_or_else(|_| PathBuf::from(s));
        // „..“ und „.“ wie path.resolve auflösen
        let mut clean = PathBuf::new();
        for c in a.components() {
            match c {
                std::path::Component::ParentDir => {
                    clean.pop();
                }
                std::path::Component::CurDir => {}
                other => clean.push(other.as_os_str()),
            }
        }
        let mut t = clean.to_string_lossy().into_owned();
        if cfg!(windows) {
            t = t.to_lowercase().replace('/', "\\");
        }
        t.trim_end_matches(['/', '\\']).to_string()
    };
    let (a, b) = (norm(p), norm(dir));
    let sep = if cfg!(windows) { '\\' } else { '/' };
    a == b || a.starts_with(&format!("{b}{sep}"))
}

pub fn open_in_file_manager(path: &str) {
    let cmd = if cfg!(windows) { "explorer.exe" } else if cfg!(target_os = "macos") { "open" } else { "xdg-open" };
    let _ = crate::platform::spawn_detached(cmd, &[path.to_string()]);
}

pub struct Part {
    pub field: String,
    pub filename: Option<String>,
    pub data: Vec<u8>,
}

fn find(hay: &[u8], needle: &[u8], from: usize) -> Option<usize> {
    if needle.is_empty() || from > hay.len() {
        return None;
    }
    hay[from..].windows(needle.len()).position(|w| w == needle).map(|p| p + from)
}

fn header_param(headers: &str, key: &str) -> Option<String> {
    let lower = headers.to_ascii_lowercase(); // gleiche Bytelängen wie headers
    let mut search = 0;
    while let Some(p) = lower[search..].find(key) {
        let at = search + p;
        // nur ganze Parameter: davor kein Buchstabe (name= vs. filename=)
        let prev_ok = at == 0 || !lower.as_bytes()[at - 1].is_ascii_alphanumeric();
        let rest = &headers[at + key.len()..];
        if prev_ok {
            let rest = rest.strip_prefix('*').unwrap_or(rest);
            if let Some(rest) = rest.strip_prefix('=') {
                let rest = rest.strip_prefix('"').unwrap_or(rest);
                let end = rest.find(['"', ';', '\r', '\n']).unwrap_or(rest.len());
                return Some(rest[..end].to_string());
            }
        }
        search = at + key.len();
    }
    None
}

/// multipart/form-data zerlegen (Felder und Dateien).
pub fn parse_multipart(body: &[u8], boundary: &str) -> Vec<Part> {
    let delim = format!("--{boundary}").into_bytes();
    let mut out = vec![];
    let Some(mut pos) = find(body, &delim, 0) else { return out };
    loop {
        let mut start = pos + delim.len();
        if body.get(start) == Some(&b'-') && body.get(start + 1) == Some(&b'-') {
            break;
        }
        if body.get(start) == Some(&b'\r') {
            start += 2;
        }
        let Some(next) = find(body, &delim, start) else { break };
        let end = next.saturating_sub(2).max(start);
        let part = &body[start..end];
        if let Some(h_end) = find(part, b"\r\n\r\n", 0) {
            let headers = String::from_utf8_lossy(&part[..h_end]).into_owned();
            let data = part[h_end + 4..].to_vec();
            let field = header_param(&headers, "name").unwrap_or_default();
            let filename = header_param(&headers, "filename");
            out.push(Part { field, filename, data });
        }
        pos = next;
    }
    out
}

fn looks_like_nzb(text: &str) -> bool {
    let l = text.to_lowercase();
    l.match_indices("<nzb").any(|(i, _)| l[i + 4..].chars().next().is_some_and(|c| c.is_whitespace() || c == '>'))
}

pub fn router(ctx: Arc<Ctx>) -> axum::Router {
    axum::Router::new()
        .fallback(handle)
        .layer(axum::extract::DefaultBodyLimit::disable())
        .with_state(ctx)
}

async fn handle(axum::extract::State(ctx): axum::extract::State<Arc<Ctx>>, req: axum::extract::Request) -> Response {
    let (parts, body) = req.into_parts();
    let method = parts.method.clone();
    // nur Methode und Pfad protokollieren – die Query kann API-Schlüssel und Passwörter enthalten
    let label = format!("{} {}", method, parts.uri.path());
    match handle_inner(&ctx, parts, body).await {
        Ok(r) => r,
        Err(e) => {
            if e.status >= 500 {
                ctx.engine.log("error", format!("HTTP {label}: {}", e.msg));
            }
            json_resp(e.status, &json!({ "error": e.msg }))
        }
    }
}

async fn read_body(body: Body) -> Result<Bytes, AppError> {
    axum::body::to_bytes(body, MAX_BODY).await.map_err(|_| AppError::new(413, "Anfrage zu groß"))
}

async fn handle_inner(ctx: &Arc<Ctx>, parts: axum::http::request::Parts, body: Body) -> Result<Response, AppError> {
    let cfg = ctx.engine.config();
    let host = parts.headers.get("host").and_then(|h| h.to_str().ok());
    // DNS-Rebinding-Schutz: nur bekannte Hostnamen akzeptieren
    if !host_allowed(host, &cfg) {
        return Err(AppError::new(403, "Unbekannter Host"));
    }
    let path = parts.uri.path().to_string();
    let q = query_map(parts.uri.query());
    if path == "/api" || path == "/sabnzbd/api" {
        let b = read_body(body).await?;
        return sab_api(ctx, &parts.method, &parts.headers, &q, b).await;
    }
    if let Some(rest) = path.strip_prefix("/api/") {
        // CSRF-Schutz: Webseiten können diesen Header nicht ohne CORS-Freigabe setzen
        let has_header = parts.headers.get("x-neobinz").and_then(|v| v.to_str().ok()) == Some("1");
        if rest != "events" && rest != "ping" && !has_header {
            return Err(AppError::new(403, "Fehlender X-NeoBinz-Header"));
        }
        let b = read_body(body).await?;
        return api(ctx, &parts.method, rest, &q, b).await;
    }
    if parts.method != Method::GET && parts.method != Method::HEAD {
        return Err(AppError::new(405, "Methode nicht erlaubt"));
    }
    serve_static(&path)
}

fn sse_stream(ctx: Arc<Ctx>, app: bool) -> impl Stream<Item = Result<SseEvent, Infallible>> {
    struct Guard(Arc<Ctx>, bool);
    impl Drop for Guard {
        fn drop(&mut self) {
            if self.1 {
                self.0.app_windows.fetch_sub(1, Ordering::SeqCst);
            }
        }
    }
    if app {
        ctx.app_windows.fetch_add(1, Ordering::SeqCst);
    }
    let rx = ctx.ui_tx.subscribe();
    let first = serde_json::to_string(&ctx.engine.state()).unwrap_or_default();
    let guard = Guard(ctx, app);
    stream::unfold((rx, Some(first), guard), |(mut rx, first, guard)| async move {
        if let Some(f) = first {
            let ev = SseEvent::default().event("state").data(f).retry(Duration::from_millis(2000));
            return Some((Ok(ev), (rx, None, guard)));
        }
        loop {
            match rx.recv().await {
                Ok((name, data)) => return Some((Ok(SseEvent::default().event(name).data(data)), (rx, None, guard))),
                Err(broadcast::error::RecvError::Lagged(_)) => continue,
                Err(broadcast::error::RecvError::Closed) => return None,
            }
        }
    })
}

/// Leitet Engine-Ereignisse an die offenen Oberflächen weiter.
pub fn spawn_event_bridge(ctx: Arc<Ctx>) {
    let mut rx = ctx.engine.subscribe();
    tokio::spawn(async move {
        loop {
            match rx.recv().await {
                Ok(Event::Tick) => {
                    if ctx.ui_tx.receiver_count() > 0 {
                        let s = serde_json::to_string(&ctx.engine.state()).unwrap_or_default();
                        let _ = ctx.ui_tx.send(("state".into(), s));
                    }
                }
                Ok(Event::Log(e)) => {
                    if ctx.ui_tx.receiver_count() > 0 {
                        let _ = ctx.ui_tx.send(("log".into(), serde_json::to_string(&e).unwrap_or_default()));
                    }
                }
                // gespeichert wird über Ctx::update_config (unter der Konfigurationssperre)
                Ok(Event::Config) => {}
                Ok(Event::Change) => {}
                Err(broadcast::error::RecvError::Lagged(_)) => continue,
                Err(broadcast::error::RecvError::Closed) => break,
            }
        }
    });
}

async fn api(ctx: &Arc<Ctx>, method: &Method, rest: &str, q: &HashMap<String, String>, body: Bytes) -> Result<Response, AppError> {
    let segs: Vec<String> = rest
        .split('/')
        .filter(|s| !s.is_empty())
        .map(|s| percent_encoding::percent_decode_str(s).decode_utf8_lossy().into_owned())
        .collect();
    let seg = |i: usize| segs.get(i).map(String::as_str).unwrap_or("");
    let pid = seg(1).to_string();
    let qp = |k: &str| q.get(k).map(String::as_str);
    let engine = &ctx.engine;
    let m = method.as_str();
    let route: (&str, &str, &str) = match (seg(0), segs.len()) {
        ("jobs", 2) => ("jobs", ":id", ""),
        ("nzblnk", 2) => ("nzblnk", ":id", ""),
        ("nzblnk", 3) => ("nzblnk", ":id", seg(2)),
        ("jobs", 3) => ("jobs", ":id", seg(2)),
        ("history", 2) if seg(1) == "clear" => ("history", "clear", ""),
        ("history", 2) => ("history", ":id", ""),
        ("history", 3) => ("history", ":id", seg(2)),
        _ => (seg(0), seg(1), seg(2)),
    };
    match (m, route) {
        ("GET", ("ping", "", "")) => send(&json!({ "app": "neobinz", "version": VERSION, "windows": ctx.app_windows.load(Ordering::SeqCst) })),
        ("POST", ("focus", "", "")) => {
            ctx.broadcast("focus", &json!({}));
            send(&json!({ "ok": true, "windows": ctx.app_windows.load(Ordering::SeqCst) }))
        }
        ("GET", ("state", "", "")) => send(&engine.state()),
        ("GET", ("stats", "", "")) => send(&engine.stats_view()),
        ("GET", ("events", "", "")) => {
            let s = sse_stream(ctx.clone(), qp("app") == Some("1"));
            let mut r = Sse::new(s).keep_alive(KeepAlive::new().interval(Duration::from_secs(20)).text("ping")).into_response();
            r.headers_mut().insert("cache-control", HeaderValue::from_static("no-cache"));
            Ok(r)
        }
        ("POST", ("add", "", "")) => {
            let name = qp("name").filter(|s| !s.is_empty()).unwrap_or("upload.nzb");
            let text = String::from_utf8_lossy(&body);
            if !looks_like_nzb(&text) {
                return Err(AppError::bad(format!("{name}: keine gültige NZB-Datei")));
            }
            let pw = qp("password").filter(|s| !s.is_empty()).map(str::to_string);
            let id = engine.add_nzb(&text, name, pw, None, None, false).await?;
            send(&json!({ "ids": [id] }))
        }
        ("POST", ("addurl", "", "")) => {
            let b = read_json(&body)?;
            let Some(url) = b.get("url").and_then(Value::as_str).filter(|s| !s.is_empty()) else {
                return Err(AppError::bad("url fehlt"));
            };
            let name = b.get("name").and_then(Value::as_str).map(str::to_string);
            let id = engine.add_url(url, name).await?;
            send(&json!({ "ids": [id] }))
        }
        ("GET", ("nzblnk", "", "")) => send(&json!({ "links": ctx.links.view() })),
        ("POST", ("nzblnk", "", "")) => {
            let b = read_json(&body)?;
            let link = b.get("link").and_then(Value::as_str).unwrap_or("");
            let id = crate::nzblnk::start(ctx, link)?;
            send(&json!({ "id": id }))
        }
        ("POST", ("nzblnk", ":id", "retry")) => {
            let link = ctx.links.failed_link(&pid).ok_or_else(|| AppError::new(404, "Suche nicht gefunden"))?;
            let id = crate::nzblnk::start(ctx, &link)?;
            ctx.links.remove(&pid);
            crate::nzblnk::publish(ctx);
            send(&json!({ "id": id }))
        }
        ("DELETE", ("nzblnk", ":id", "")) => {
            if !ctx.links.remove(&pid) {
                return Err(AppError::new(404, "Suche nicht gefunden"));
            }
            crate::nzblnk::publish(ctx);
            ok()
        }
        ("POST", ("pause", "", "")) => {
            engine.set_paused(true);
            ok()
        }
        ("POST", ("resume", "", "")) => {
            engine.set_paused(false);
            ok()
        }
        ("POST", ("speedlimit", "", "")) => {
            let b = read_json(&body)?;
            let bps = b.get("bps").and_then(|v| v.as_f64().or_else(|| v.as_str().and_then(|s| s.parse().ok())));
            let Some(bps) = bps.filter(|x| x.is_finite() && *x >= 0.0) else { return Err(AppError::bad("Ungültiger Wert")) };
            let bps = bps.round() as u64;
            engine.set_speed_limit(bps);
            ctx.update_config(|cur| {
                let mut c = cur.clone();
                c.speed_limit_bps = bps;
                Ok(c)
            })
            .await?;
            ok()
        }
        ("POST", ("jobs", ":id", "pause")) => {
            engine.pause_job(&pid, true)?;
            ok()
        }
        ("POST", ("jobs", ":id", "resume")) => {
            engine.pause_job(&pid, false)?;
            ok()
        }
        ("POST", ("jobs", ":id", "ignore-space")) => {
            engine.ignore_space(&pid)?;
            ok()
        }
        ("POST", ("jobs", ":id", "move")) => {
            let b = read_json(&body)?;
            engine.move_job(&pid, b.get("index").and_then(Value::as_f64).unwrap_or(0.0))?;
            ok()
        }
        ("PATCH", ("jobs", ":id", "")) => {
            let b = read_json(&body)?;
            engine.update_job(&pid, &b)?;
            ok()
        }
        ("DELETE", ("jobs", ":id", "")) => {
            engine.delete_job(&pid, qp("files") == Some("1")).await?;
            ok()
        }
        ("GET", ("jobs", ":id", "nzb")) => {
            let (name, xml) = engine.export_nzb(&pid)?;
            let mut r = Response::new(Body::from(xml));
            let enc = percent_encoding::utf8_percent_encode(&name, percent_encoding::NON_ALPHANUMERIC).to_string();
            r.headers_mut().insert("content-type", HeaderValue::from_static("application/x-nzb"));
            if let Ok(v) = HeaderValue::from_str(&format!("attachment; filename*=UTF-8''{enc}")) {
                r.headers_mut().insert("content-disposition", v);
            }
            Ok(r)
        }
        ("POST", ("history", ":id", "retry")) => {
            engine.retry_history(&pid).await?;
            ok()
        }
        ("POST", ("history", ":id", "delete-files")) => {
            let message = engine.delete_history_files(&pid).await?;
            send(&json!({ "ok": true, "message": message }))
        }
        ("DELETE", ("history", ":id", "")) => {
            engine.delete_history(Some(&pid));
            ok()
        }
        ("POST", ("history", "clear", "")) => {
            engine.delete_history(None);
            ok()
        }
        ("GET", ("config", "", "")) => Ok(json_resp(200, &mask_config(&engine.config()))),
        ("PUT", ("config", "", "")) => {
            let mut b = read_json(&body)?;
            let next = ctx
                .update_config(|cur| {
                    if let Some(list) = b.get_mut("servers").and_then(Value::as_array_mut) {
                        list.iter_mut().for_each(|x| unmask_server(x, cur));
                    }
                    if let Some(list) = b.get_mut("indexers").and_then(Value::as_array_mut) {
                        list.iter_mut().for_each(|x| unmask_indexer(x, cur));
                    }
                    Ok(normalize_config(&b, cur))
                })
                .await?;
            Ok(json_resp(200, &mask_config(&next)))
        }
        ("POST", ("settings", "export", "")) => {
            let b = read_json(&body)?;
            let cfg = engine.config();
            let (sections, secrets) = (b["sections"].clone(), b["secrets"].as_bool().unwrap_or(false));
            let pw = b["password"].as_str().unwrap_or("").to_string();
            let now = chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true);
            let stats = engine.stats_value();
            let f = tokio::task::spawn_blocking(move || transfer::export_settings(&cfg, Some(&stats), &sections, secrets, &pw, VERSION, &now))
                .await
                .map_err(|e| AppError::internal(e.to_string()))??;
            send(&f)
        }
        ("POST", ("settings", "import-preview", "")) => {
            let b = read_json(&body)?;
            let pw = b["password"].as_str().unwrap_or("").to_string();
            let p = tokio::task::spawn_blocking(move || transfer::preview_import(&b["file"], &pw))
                .await
                .map_err(|e| AppError::internal(e.to_string()))??;
            send(&p)
        }
        ("POST", ("settings", "import", "")) => {
            let b = read_json(&body)?;
            let pw = b["password"].as_str().unwrap_or("").to_string();
            let file = b["file"].clone();
            let plain = tokio::task::spawn_blocking(move || transfer::to_plain(&file, &pw))
                .await
                .map_err(|e| AppError::internal(e.to_string()))??;
            let mut out = (vec![], vec![], None);
            let next = ctx
                .update_config(|cur| {
                    let a = transfer::apply_import(cur, &plain, "", &b["sections"], &transfer::FsCheck::default())?;
                    out = (a.notes, a.applied, a.stats);
                    Ok(a.config)
                })
                .await?;
            if let Some(s) = &out.2 {
                engine.import_stats(s);
            }
            engine.log("info", format!("Einstellungen importiert: {}", out.1.join(", ")));
            send(&json!({ "ok": true, "applied": out.1, "notes": out.0, "config": mask_config(&next) }))
        }
        ("POST", ("servers", "test", "")) => {
            let mut b = read_json(&body)?;
            if b.is_null() {
                b = json!({});
            }
            unmask_server(&mut b, &engine.config());
            let s = normalize_server(&b);
            if s.host.is_empty() {
                return Err(AppError::bad("Host fehlt"));
            }
            send(&compat::test_server(&s).await)
        }
        ("GET", ("search", "", "")) => {
            let text = qp("q").unwrap_or("").trim().to_string();
            if text.is_empty() {
                return Err(AppError::bad("Suchbegriff fehlt"));
            }
            let int = |k: &str, max: u32| {
                qp(k).and_then(|v| v.parse::<f64>().ok()).filter(|n| n.is_finite() && *n > 0.0).map(|n| (n.floor().min(max as f64)) as u32)
            };
            let cat: String = qp("cat").unwrap_or("").chars().filter(|c| c.is_ascii_digit() || *c == ',').collect();
            let query = compat::SearchQuery {
                q: text.chars().take(300).collect(),
                cat: if cat.is_empty() { None } else { Some(cat) },
                limit: Some(int("limit", 500).unwrap_or(100)),
                offset: int("offset", 100_000),
                sort: qp("sort").map(str::to_string),
                maxage: int("maxage", 100_000),
            };
            let cfg = engine.config();
            let only = qp("ix").filter(|s| !s.is_empty());
            let mut result = compat::search_indexers(&cfg.indexers, &query, only).await?;
            // Download-Links (enthalten bei Newznab meist den API-Schlüssel) bleiben im Dienst
            compat::take_download_links(&mut result, |k, l| ctx.remember_grab_link(k, l));
            send(&result)
        }
        ("POST", ("search", "grab", "")) => {
            let b = read_json(&body)?;
            let cfg = engine.config();
            let ixid = b.get("indexerId").and_then(Value::as_str).unwrap_or("");
            let Some(ix) = cfg.indexers.iter().find(|x| x.id == ixid) else { return Err(AppError::new(404, "Indexer nicht gefunden")) };
            let Some(guid) = b.get("guid").and_then(Value::as_str).filter(|g| !g.is_empty()) else {
                return Err(AppError::bad("Release fehlt"));
            };
            let link = ctx.grab_links.lock().unwrap().0.get(&format!("{}|{guid}", ix.id)).cloned();
            let xml = compat::fetch_nzb(ix, guid, link.as_deref()).await.map_err(|e| AppError::new(502, e))?;
            let title = b
                .get("title")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|t| !t.is_empty())
                .map(|t| t.chars().take(250).collect::<String>())
                .unwrap_or_else(|| guid.to_string());
            let paused = b.get("paused").and_then(Value::as_bool) == Some(true);
            let id = engine
                .add_nzb(&xml, &format!("{title}.nzb"), None, None, Some(title.clone()), paused)
                .await
                .map_err(|e| AppError::new(502, format!("NZB vom Indexer unbrauchbar: {e}")))?;
            engine.log("info", format!("Von {} geladen: {title}", ix.name));
            send(&json!({ "id": id }))
        }
        ("POST", ("indexers", "test", "")) => {
            let mut b = read_json(&body)?;
            if b.is_null() {
                b = json!({});
            }
            unmask_indexer(&mut b, &engine.config());
            send(&compat::test_indexer(&normalize_indexer(&b)).await)
        }
        ("GET", ("indexers", "categories", "")) => {
            let cfg = engine.config();
            let want = qp("ix");
            let ix = cfg.indexers.iter().find(|x| Some(x.id.as_str()) == want).or_else(|| cfg.indexers.iter().find(|x| x.enabled));
            let Some(ix) = ix else { return send(&json!([])) };
            let cats = compat::indexer_categories(ix).await.map_err(|e| AppError::new(502, e))?;
            send(&cats)
        }
        ("GET", ("log", "", "")) => send(&engine.logs()),
        ("POST", ("shutdown", "", "")) => {
            // „update=1“ schickt nur „Beenden“ in der Oberfläche. Installer beenden ohne: Sie ersetzen die Dateien selbst.
            let post = engine.state().queue.iter().any(|j| j.status.is_post());
            let version = ctx.updater.ready_version().filter(|_| qp("update") == Some("1") && engine.config().ui.auto_update && !post);
            if version.is_some() {
                ctx.updater.request(AfterStop::Install);
            }
            // offene Fenster schließen sich selbst (z. B. beim Update durch den Installer)
            ctx.broadcast("bye", &json!({}));
            ctx.stop_soon();
            send(&json!({ "ok": true, "installing": version }))
        }
        ("GET", ("update", "", "")) => send(&ctx.updater.view()),
        ("POST", ("update", "check", "")) => {
            ctx.updater.check(engine.config().ui.auto_update).await.map_err(|e| AppError::new(502, e))?;
            send(&ctx.updater.view())
        }
        ("POST", ("update", "seen", "")) => {
            ctx.updater.seen();
            ok()
        }
        ("POST", ("update", "install", "")) => {
            const BUSY: &str = "Es läuft noch ein Download oder eine Nachbearbeitung. Bitte warten oder alles pausieren.";
            if ctx.busy() {
                return Err(AppError::new(409, BUSY));
            }
            if ctx.updater.ready_version().is_none() {
                ctx.updater.check(true).await.map_err(|e| AppError::new(502, e))?;
            }
            let Some(v) = ctx.updater.ready_version() else { return Err(AppError::new(409, "Es gibt keine neue Version zum Einspielen.")) };
            if ctx.busy() {
                return Err(AppError::new(409, BUSY));
            }
            engine.log("info", format!("Version {v} wird eingespielt, NeoBinz startet neu"));
            ctx.updater.request(AfterStop::InstallAndRestart);
            ctx.stop_soon();
            send(&json!({ "ok": true, "installing": v }))
        }
        ("POST", ("tools", "rescan", "")) => send(&engine.rescan_tools().await),
        ("POST", ("integration", "nzb-handler", "")) => {
            let message = compat::register_nzb_handler(&ctx.exe).await.map_err(AppError::internal)?;
            engine.log("info", message.clone());
            send(&json!({ "message": message }))
        }
        ("POST", ("import", "altbinz", "")) => {
            let r = compat::import_altbinz(&engine.config()).await;
            if r.found {
                ctx.set_config(r.config.clone()).await?;
                for l in &r.summary {
                    engine.log("info", format!("Alt.Binz-Import: {l}"));
                }
                send(&json!({ "summary": r.summary }))
            } else {
                Ok(json_resp(404, &json!({ "error": r.summary.first().cloned().unwrap_or_default() })))
            }
        }
        ("GET", ("integration", "mcp", "")) => send(&crate::mcp::launch_info(&ctx.exe)),
        ("POST", ("open-folder", "", "")) => {
            let b = read_json(&body)?;
            let path = b.get("path").and_then(Value::as_str).unwrap_or("").to_string();
            let c = engine.config();
            // Nur Ordner unterhalb der konfigurierten Download-Ordner öffnen
            if !is_inside(&path, &c.complete_dir) && !is_inside(&path, &c.download_dir) {
                return Err(AppError::bad("Ordner liegt außerhalb der Download-Ordner"));
            }
            // nur Ordner – eine Datei würde der Dateimanager öffnen bzw. ausführen
            if !Path::new(&path).is_dir() {
                return Err(AppError::bad("Ordner nicht gefunden"));
            }
            open_in_file_manager(&path);
            ok()
        }
        _ => Err(AppError::new(404, "Unbekannter API-Pfad")),
    }
}

// ------------------------------------------------------------ SABnzbd-API
async fn sab_api(ctx: &Arc<Ctx>, method: &Method, headers: &HeaderMap, q: &HashMap<String, String>, body: Bytes) -> Result<Response, AppError> {
    let cfg = ctx.engine.config();
    let mut fields: HashMap<String, String> = HashMap::new();
    let mut files: Vec<Part> = vec![];
    if method == Method::POST {
        let ct = headers.get("content-type").and_then(|v| v.to_str().ok()).unwrap_or("").to_string();
        let ctl = ct.to_lowercase();
        if ctl.starts_with("multipart/form-data") {
            let Some(b) = header_param(&ct, "boundary") else { return Err(AppError::bad("multipart ohne boundary")) };
            for p in parse_multipart(&body, &b) {
                if p.filename.is_some() {
                    files.push(p);
                } else {
                    fields.insert(p.field.clone(), String::from_utf8_lossy(&p.data).into_owned());
                }
            }
        } else if ctl.starts_with("application/x-www-form-urlencoded") {
            for (k, v) in url::form_urlencoded::parse(&body) {
                fields.insert(k.into_owned(), v.into_owned());
            }
        }
    }
    let param = |k: &str| q.get(k).or_else(|| fields.get(k)).cloned();
    let mode = param("mode");
    let output = param("output").unwrap_or_else(|| "json".into()).to_lowercase();
    let out = |v: Value| -> Result<Response, AppError> {
        if output == "text" {
            let t = match v.get("version").and_then(Value::as_str) {
                Some(ver) => ver.to_string(),
                None if v.get("status").and_then(Value::as_bool) == Some(true) => "ok".into(),
                None => v.get("error").and_then(Value::as_str).unwrap_or("").to_string(),
            };
            let mut r = Response::new(Body::from(t));
            r.headers_mut().insert("content-type", HeaderValue::from_static("text/plain; charset=utf-8"));
            Ok(r)
        } else {
            Ok(json_resp(200, &v))
        }
    };
    if mode.as_deref() == Some("version") {
        return out(json!({ "version": "4.3.0" }));
    }
    let key = param("apikey").or_else(|| param("nzbkey")).unwrap_or_default();
    if !safe_equal(&key, &cfg.ui.api_key) {
        return Ok(json_resp(403, &json!({ "status": false, "error": "API Key Incorrect" })));
    }
    let password = param("password").filter(|s| !s.is_empty());
    let category = param("cat").filter(|c| !c.is_empty() && c != "*" && c != "Default");
    let nzbname = param("nzbname").map(|n| crate::engine::strip_nzb_ext(&n).to_string()).filter(|n| !n.is_empty());
    let paused = param("priority").as_deref() == Some("-2");
    let engine = &ctx.engine;
    match mode.as_deref() {
        Some("addfile") => {
            let f = files.iter().find(|x| x.field == "name" || x.field == "nzbfile").or(files.first());
            let Some(f) = f else { return out(json!({ "status": false, "error": "Keine Datei übergeben" })) };
            if f.data.starts_with(b"PK") {
                return out(json!({ "status": false, "error": "ZIP-komprimierte NZBs werden nicht unterstützt – bitte compression = \"none\" einstellen" }));
            }
            let fname = f.filename.clone().filter(|s| !s.is_empty()).unwrap_or_else(|| "upload.nzb".into());
            let text = String::from_utf8_lossy(&f.data);
            if !looks_like_nzb(&text) {
                return out(json!({ "status": false, "error": "Keine gültige NZB" }));
            }
            let id = engine.add_nzb(&text, &fname, password, category, nzbname, paused).await?;
            out(json!({ "status": true, "nzo_ids": [format!("SABnzbd_nzo_{id}")] }))
        }
        Some("addurl") => {
            let Some(u) = param("name").filter(|s| !s.is_empty()) else { return out(json!({ "status": false, "error": "URL fehlt" })) };
            let id = engine.add_url(&u, param("nzbname")).await?;
            out(json!({ "status": true, "nzo_ids": [format!("SABnzbd_nzo_{id}")] }))
        }
        Some("get_cats") => out(json!({ "categories": ["*"] })),
        Some("queue") => {
            let st = engine.state();
            let mb = |b: u64| format!("{:.2}", b as f64 / 1_048_576.0);
            let slots: Vec<Value> = st
                .queue
                .iter()
                .enumerate()
                .map(|(i, j)| {
                    json!({
                        "index": i, "nzo_id": format!("SABnzbd_nzo_{}", j.id), "filename": j.name, "status": j.status.as_str(),
                        "mb": mb(j.total_bytes), "mbleft": mb(j.total_bytes.saturating_sub(j.done_bytes)),
                        "percentage": format!("{}", (j.progress * 100.0).round() as i64),
                    })
                })
                .collect();
            out(json!({ "queue": {
                "status": if st.paused { "Paused" } else if !st.queue.is_empty() { "Downloading" } else { "Idle" },
                "paused": st.paused,
                "kbpersec": format!("{:.2}", st.speed_bps as f64 / 1024.0),
                "mbleft": mb(st.queue_bytes_left),
                "noofslots": st.queue.len(),
                "slots": slots,
            }}))
        }
        Some("pause") => {
            engine.set_paused(true);
            out(json!({ "status": true }))
        }
        Some("resume") => {
            engine.set_paused(false);
            out(json!({ "status": true }))
        }
        _ => out(json!({ "status": false, "error": "not implemented" })),
    }
}

// ------------------------------------------------------------ Statisch
fn mime(path: &str) -> &'static str {
    let ext = path.rsplit('.').next().unwrap_or("").to_lowercase();
    match ext.as_str() {
        "html" => "text/html; charset=utf-8",
        "js" => "text/javascript; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "svg" => "image/svg+xml",
        "png" => "image/png",
        "json" => "application/json",
        "webmanifest" => "application/manifest+json",
        "ico" => "image/x-icon",
        _ => "application/octet-stream",
    }
}

fn serve_static(pathname: &str) -> Result<Response, AppError> {
    let mut rel = percent_encoding::percent_decode_str(pathname).decode_utf8_lossy().into_owned();
    if rel.is_empty() || rel == "/" {
        rel = "/index.html".into();
    }
    let rel = rel.trim_start_matches('/');
    if rel.split(['/', '\\']).any(|p| p == "..") {
        return Err(AppError::new(403, "Verboten"));
    }
    let Some(file) = UI.get_file(rel) else { return Err(AppError::new(404, "Nicht gefunden")) };
    let mut r = Response::new(Body::from(file.contents()));
    let h = r.headers_mut();
    h.insert("content-type", HeaderValue::from_static(mime(rel)));
    h.insert("cache-control", HeaderValue::from_static("no-cache"));
    h.insert("x-content-type-options", HeaderValue::from_static("nosniff"));
    h.insert(
        "content-security-policy",
        HeaderValue::from_static("default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'"),
    );
    h.insert("x-frame-options", HeaderValue::from_static("DENY"));
    Ok(r)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn multipart() {
        let body = b"--XyZ\r\nContent-Disposition: form-data; name=\"mode\"\r\n\r\naddfile\r\n--XyZ\r\nContent-Disposition: form-data; name=\"name\"; filename=\"a.nzb\"\r\nContent-Type: application/x-nzb\r\n\r\n<nzb>\r\n</nzb>\r\n--XyZ--\r\n";
        let p = parse_multipart(body, "XyZ");
        assert_eq!(p.len(), 2);
        assert_eq!(p[0].field, "mode");
        assert_eq!(p[0].data, b"addfile");
        assert_eq!(p[1].field, "name");
        assert_eq!(p[1].filename.as_deref(), Some("a.nzb"));
        assert_eq!(p[1].data, b"<nzb>\r\n</nzb>");
    }

    #[test]
    fn hosts() {
        let mut c = nb_core::config::default_config();
        assert!(host_allowed(Some("127.0.0.1:6790"), &c));
        assert!(host_allowed(Some("localhost"), &c));
        assert!(host_allowed(Some("[::1]:6790"), &c));
        assert!(!host_allowed(Some("evil.example.com"), &c));
        assert!(!host_allowed(None, &c));
        c.ui.host = "0.0.0.0".into();
        assert!(host_allowed(Some("192.168.1.5:6790"), &c));
        assert!(host_allowed(Some("meinpc:6790"), &c));
        assert!(!host_allowed(Some("evil.example.com"), &c));
    }

    #[test]
    fn inside() {
        let base = std::env::temp_dir().join("nb-x");
        let b = base.to_string_lossy().into_owned();
        assert!(is_inside(&base.join("a").to_string_lossy(), &b));
        assert!(is_inside(&b, &b));
        assert!(!is_inside(&format!("{b}2"), &b));
        assert!(!is_inside("", &b));
        let up = base.join("a").join("..").join("..").join("x");
        assert!(!is_inside(&up.to_string_lossy(), &b));
    }

    #[test]
    fn nzb_detection() {
        assert!(looks_like_nzb("<?xml?><nzb xmlns=\"x\">"));
        assert!(looks_like_nzb("<NZB>"));
        assert!(!looks_like_nzb("<nzbx>"));
    }

    #[test]
    fn ui_embedded() {
        assert!(UI.get_file("index.html").is_some());
        assert!(serve_static("/../secret").is_err());
        assert!(serve_static("/").is_ok());
    }

    #[test]
    fn masking() {
        let mut c = nb_core::config::default_config();
        c.servers.push(normalize_server(&json!({"host":"h","password":"geheim","id":"s1"})));
        let m = mask_config(&c);
        assert_eq!(m["servers"][0]["password"], SECRET_MASK);
        let mut back = m["servers"][0].clone();
        unmask_server(&mut back, &c);
        assert_eq!(back["password"], "geheim");
    }
}
