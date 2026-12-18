//! MCP-Server (Model Context Protocol) für KI-Assistenten wie Claude.
//!   neobinz --mcp      (stdio, eine JSON-RPC-Nachricht pro Zeile)
//! Spricht ausschließlich mit der lokal laufenden NeoBinz-Instanz über deren HTTP-API (127.0.0.1)
//! und startet sie bei Bedarf im Hintergrund. Geheimnisse (Passwörter, API-Schlüssel) werden nie
//! ausgegeben – die Suche liefert keine Download-Links.
use serde_json::{json, Value};
use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt};
use tokio::sync::Mutex;

const PROTOCOL_FALLBACK: &str = "2025-06-18";

#[derive(Debug)]
pub struct McpError(pub String);
impl std::fmt::Display for McpError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}
fn err<T>(m: impl Into<String>) -> Result<T, McpError> {
    Err(McpError(m.into()))
}

// ---------------------------------------------------------------- Formatierung
pub fn fmt_bytes(n: Option<f64>) -> String {
    let Some(n) = n.filter(|x| x.is_finite()) else { return "–".into() };
    let u = ["B", "KB", "MB", "GB", "TB"];
    let (mut i, mut v) = (0, n);
    while v >= 1024.0 && i < u.len() - 1 {
        v /= 1024.0;
        i += 1;
    }
    let s = if i == 0 { format!("{v:.0}") } else if v < 10.0 { format!("{v:.2}") } else { format!("{v:.1}") };
    format!("{} {}", s.replace('.', ","), u[i])
}

fn now_ms() -> f64 {
    nb_core::util::now_ms() as f64
}

fn fmt_age(ms: Option<f64>) -> String {
    let Some(ms) = ms.filter(|m| *m != 0.0) else { return "–".into() };
    let d = (now_ms() - ms) / 86_400_000.0;
    if d < 1.0 / 24.0 {
        return format!("{} Min.", ((d * 1440.0).round() as i64).max(1));
    }
    if d < 1.0 {
        return format!("{} Std.", (d * 24.0).round() as i64);
    }
    if d < 365.0 {
        let r = d.round() as i64;
        return format!("{r} {}", if r == 1 { "Tag" } else { "Tage" });
    }
    let y = (d / 365.0).round() as i64;
    format!("{y} {}", if y == 1 { "Jahr" } else { "Jahre" })
}

fn fmt_eta(s: Option<f64>) -> String {
    let Some(s) = s.filter(|x| x.is_finite()) else { return "–".into() };
    let h = (s / 3600.0).floor() as i64;
    let m = ((s % 3600.0) / 60.0).floor() as i64;
    if h > 0 { format!("{h} Std. {m} Min.") } else { format!("{} Min.", m.max(1)) }
}

fn status_de(s: &str) -> &str {
    match s {
        "queued" => "wartet",
        "downloading" => "lädt",
        "paused" => "pausiert",
        "verifying" => "prüft (par2)",
        "repairing" => "repariert",
        "extracting" => "entpackt",
        "postprocessing" => "Nachbearbeitung",
        "done" => "fertig",
        "failed" => "fehlgeschlagen",
        other => other,
    }
}

fn norm_name(s: &str) -> String {
    let l = s.to_lowercase();
    let l = l.strip_suffix(".nzb").unwrap_or(&l);
    let mut out = String::new();
    let mut sep = false;
    for c in l.chars() {
        if c.is_whitespace() || c == '.' || c == '_' || c == '-' {
            if !sep {
                out.push('.');
                sep = true;
            }
        } else {
            out.push(c);
            sep = false;
        }
    }
    out
}

fn f(v: &Value, k: &str) -> Option<f64> {
    v.get(k).and_then(Value::as_f64)
}
fn s<'a>(v: &'a Value, k: &str) -> &'a str {
    v.get(k).and_then(Value::as_str).unwrap_or("")
}
fn arr<'a>(v: &'a Value, k: &str) -> &'a [Value] {
    v.get(k).and_then(Value::as_array).map(Vec::as_slice).unwrap_or(&[])
}

// ---------------------------------------------------------------- Verbindung zu NeoBinz
type StartFn = Arc<dyn Fn() + Send + Sync>;

pub struct Client {
    base: String,
    http: reqwest::Client,
    start_app: StartFn,
    starting: Mutex<()>,
}

impl Client {
    pub fn new(base: String, start_app: StartFn) -> Self {
        Self { base, http: crate::http::local_client(Duration::from_secs(120)), start_app, starting: Mutex::new(()) }
    }

    async fn ensure_running(&self) -> Result<(), McpError> {
        let _g = self.starting.lock().await;
        if self.ping().await {
            return Ok(());
        }
        eprintln!("NeoBinz läuft nicht – wird im Hintergrund gestartet …");
        (self.start_app)();
        let t0 = std::time::Instant::now();
        while t0.elapsed() < Duration::from_secs(30) {
            tokio::time::sleep(Duration::from_millis(500)).await;
            if self.ping().await {
                return Ok(());
            }
        }
        err("NeoBinz ließ sich nicht starten")
    }

    async fn ping(&self) -> bool {
        matches!(self.http.get(format!("{}/api/ping", self.base)).timeout(Duration::from_secs(2)).send().await, Ok(r) if r.status().is_success())
    }

    fn request(&self, method: &str, path: &str, body: Option<&Value>, raw: Option<&[u8]>) -> reqwest::RequestBuilder {
        let m = reqwest::Method::from_bytes(method.as_bytes()).unwrap_or(reqwest::Method::GET);
        let mut r = self.http.request(m, format!("{}{}", self.base, path)).header("X-NeoBinz", "1");
        if let Some(b) = body {
            r = r.header("Content-Type", "application/json").body(b.to_string());
        } else if let Some(raw) = raw {
            r = r.header("Content-Type", "application/x-nzb").body(raw.to_vec());
        }
        r
    }

    pub async fn call(&self, method: &str, path: &str, body: Option<Value>, raw: Option<Vec<u8>>) -> Result<Value, McpError> {
        let res = match self.request(method, path, body.as_ref(), raw.as_deref()).send().await {
            Ok(r) => r,
            Err(_) => {
                self.ensure_running().await?;
                self.request(method, path, body.as_ref(), raw.as_deref())
                    .send()
                    .await
                    .map_err(|e| McpError(format!("NeoBinz nicht erreichbar oder Fehler: {e}")))?
            }
        };
        let status = res.status();
        let text = res.text().await.unwrap_or_default();
        let data: Value = if text.is_empty() { Value::Null } else { serde_json::from_str(&text).unwrap_or(Value::String(text)) };
        if !status.is_success() {
            return match data.get("error").and_then(Value::as_str) {
                Some(e) => err(e),
                None => err(format!("NeoBinz meldet HTTP {}", status.as_u16())),
            };
        }
        Ok(data)
    }
    pub async fn get(&self, path: &str) -> Result<Value, McpError> {
        self.call("GET", path, None, None).await
    }
}

fn enc(s: &str) -> String {
    percent_encoding::utf8_percent_encode(s, percent_encoding::NON_ALPHANUMERIC).to_string()
}

fn query(pairs: &[(&str, String)]) -> String {
    pairs.iter().map(|(k, v)| format!("{k}={}", enc(v))).collect::<Vec<_>>().join("&")
}

// ---------------------------------------------------------------- Werkzeuge
pub struct Tools {
    api: Client,
    /// Treffer der letzten Suche (damit „lade Nummer 3“ funktioniert)
    last_results: Mutex<Vec<Value>>,
}

type ToolFuture<'a> = Pin<Box<dyn Future<Output = Result<String, McpError>> + Send + 'a>>;

impl Tools {
    pub fn new(api: Client) -> Self {
        Self { api, last_results: Mutex::new(vec![]) }
    }

    pub fn list() -> Value {
        let sorts = ["posted_desc", "posted_asc", "size_desc", "size_asc", "name_asc", "name_desc", "stats_desc", "files_desc"];
        json!([
            { "name": "search", "title": "Indexer durchsuchen",
              "description": "Sucht über die in NeoBinz eingerichteten Indexer (z. B. Treasure-Maps, Newznab) nach Releases. Liefert eine nummerierte Liste mit Größe, Alter, Kategorie und Hinweisen (Passwort, schon in der Warteschlange, schon geladen). Mit „download“ und der Nummer wird ein Treffer geladen.",
              "inputSchema": { "type": "object", "properties": {
                  "query": { "type": "string", "description": "Suchbegriff" },
                  "limit": { "type": "integer", "minimum": 1, "maximum": 100, "description": "Anzahl Treffer (Standard 25)" },
                  "sort": { "type": "string", "enum": sorts, "description": "Sortierung (Standard: neueste zuerst)" },
                  "max_age_days": { "type": "integer", "minimum": 1, "description": "nur Releases, die höchstens so alt sind" },
                  "category": { "type": "string", "description": "Kategorie-ID(s) des Indexers, kommagetrennt (siehe categories)" },
                  "indexer": { "type": "string", "description": "nur diesen Indexer (ID oder Name)" } },
                "required": ["query"] },
              "annotations": { "readOnlyHint": true, "openWorldHint": true } },
            { "name": "download", "title": "Treffer laden",
              "description": "Lädt einen oder mehrere Treffer der letzten Suche (Nummern aus „search“) als NZB vom Indexer und legt sie in die NeoBinz-Warteschlange.",
              "inputSchema": { "type": "object", "properties": {
                  "numbers": { "type": "array", "items": { "type": "integer", "minimum": 1 }, "description": "Nummern aus der letzten Suche, z. B. [2] oder [1, 4]" },
                  "paused": { "type": "boolean", "description": "pausiert hinzufügen (Standard: nein)" } },
                "required": ["numbers"] },
              "annotations": { "readOnlyHint": false, "destructiveHint": false, "openWorldHint": true } },
            { "name": "add_nzb", "title": "NZB hinzufügen",
              "description": "Fügt eine NZB-Datei (lokaler Pfad) oder einen NZB-Link (http/https) zur Warteschlange hinzu.",
              "inputSchema": { "type": "object", "properties": {
                  "path": { "type": "string", "description": "Pfad zu einer .nzb-Datei auf diesem Rechner" },
                  "url": { "type": "string", "description": "http(s)-Link zu einer NZB" },
                  "name": { "type": "string", "description": "Anzeigename (optional)" },
                  "password": { "type": "string", "description": "Archiv-Passwort (optional)" } } },
              "annotations": { "readOnlyHint": false, "destructiveHint": false } },
            { "name": "status", "title": "Status und Warteschlange",
              "description": "Zeigt Gesamtgeschwindigkeit, Restzeit, freien Speicher, Server-Zustand und alle Jobs der Warteschlange mit Fortschritt.",
              "inputSchema": { "type": "object", "properties": {} },
              "annotations": { "readOnlyHint": true } },
            { "name": "history", "title": "Verlauf",
              "description": "Zeigt die zuletzt fertigen oder fehlgeschlagenen Downloads mit Ergebnis und Zielordner.",
              "inputSchema": { "type": "object", "properties": { "limit": { "type": "integer", "minimum": 1, "maximum": 100, "description": "Anzahl (Standard 15)" } } },
              "annotations": { "readOnlyHint": true } },
            { "name": "pause", "title": "Pausieren",
              "description": "Pausiert alle Downloads oder einen einzelnen Job (ID oder Teil des Namens).",
              "inputSchema": { "type": "object", "properties": { "job": { "type": "string", "description": "Job-ID oder Teil des Namens; leer = alles" } } },
              "annotations": { "readOnlyHint": false, "destructiveHint": false, "idempotentHint": true } },
            { "name": "resume", "title": "Fortsetzen",
              "description": "Setzt alle Downloads oder einen einzelnen Job (ID oder Teil des Namens) fort.",
              "inputSchema": { "type": "object", "properties": { "job": { "type": "string", "description": "Job-ID oder Teil des Namens; leer = alles" } } },
              "annotations": { "readOnlyHint": false, "destructiveHint": false, "idempotentHint": true } },
            { "name": "move_job", "title": "Job verschieben",
              "description": "Ändert die Reihenfolge: verschiebt einen Job an eine Position der Warteschlange (1 = ganz oben).",
              "inputSchema": { "type": "object", "properties": { "job": { "type": "string" }, "position": { "type": "integer", "minimum": 1 } }, "required": ["job", "position"] },
              "annotations": { "readOnlyHint": false, "destructiveHint": false, "idempotentHint": true } },
            { "name": "remove_job", "title": "Job entfernen",
              "description": "Entfernt einen Job aus der Warteschlange. Mit delete_files=true werden auch die schon geladenen Teile gelöscht.",
              "inputSchema": { "type": "object", "properties": { "job": { "type": "string" }, "delete_files": { "type": "boolean", "description": "geladene Teile löschen (Standard: nein)" } }, "required": ["job"] },
              "annotations": { "readOnlyHint": false, "destructiveHint": true } },
            { "name": "retry", "title": "Erneut versuchen",
              "description": "Startet einen fehlgeschlagenen Download aus dem Verlauf erneut (ID aus „history“).",
              "inputSchema": { "type": "object", "properties": { "id": { "type": "string" } }, "required": ["id"] },
              "annotations": { "readOnlyHint": false, "destructiveHint": false } },
            { "name": "set_speed_limit", "title": "Geschwindigkeit begrenzen",
              "description": "Setzt das Download-Limit in MB/s (0 = unbegrenzt).",
              "inputSchema": { "type": "object", "properties": { "mb_per_s": { "type": "number", "minimum": 0 } }, "required": ["mb_per_s"] },
              "annotations": { "readOnlyHint": false, "destructiveHint": false, "idempotentHint": true } },
            { "name": "log", "title": "Protokoll",
              "description": "Zeigt die letzten Protokollzeilen, optional gefiltert nach Job-Name/Text oder nur Warnungen/Fehler.",
              "inputSchema": { "type": "object", "properties": {
                  "lines": { "type": "integer", "minimum": 1, "maximum": 500, "description": "Anzahl (Standard 40)" },
                  "filter": { "type": "string", "description": "nur Zeilen, die diesen Text enthalten" },
                  "problems_only": { "type": "boolean", "description": "nur Warnungen und Fehler" } } },
              "annotations": { "readOnlyHint": true } },
            { "name": "categories", "title": "Indexer-Kategorien",
              "description": "Listet die Kategorien (IDs) eines Indexers, z. B. um die Suche einzugrenzen.",
              "inputSchema": { "type": "object", "properties": { "indexer": { "type": "string", "description": "ID oder Name (Standard: erster aktiver)" } } },
              "annotations": { "readOnlyHint": true, "openWorldHint": true } }
        ])
    }

    async fn find_job(&self, r: &Value) -> Result<Value, McpError> {
        let st = self.api.get("/api/state").await?;
        let r = match r {
            Value::String(s) => s.trim().to_string(),
            Value::Null => String::new(),
            other => other.to_string(),
        };
        if r.is_empty() {
            return err("job fehlt (ID oder Teil des Namens)");
        }
        let q = arr(&st, "queue");
        if let Some(j) = q.iter().find(|j| s(j, "id") == r) {
            return Ok(j.clone());
        }
        let lr = r.to_lowercase();
        let hits: Vec<&Value> = q.iter().filter(|j| s(j, "name").to_lowercase().contains(&lr)).collect();
        match hits.len() {
            1 => Ok(hits[0].clone()),
            0 => err(format!("Kein Job in der Warteschlange passt zu „{r}“")),
            _ => err(format!(
                "„{r}“ ist mehrdeutig: {}",
                hits.iter().map(|j| format!("{} ({})", s(j, "name"), s(j, "id"))).collect::<Vec<_>>().join("; ")
            )),
        }
    }

    async fn find_indexer(&self, want: &str) -> Result<String, McpError> {
        let cfg = self.api.get("/api/config").await?;
        let r = want.to_lowercase();
        arr(&cfg, "indexers")
            .iter()
            .find(|x| s(x, "id") == want || s(x, "name").to_lowercase().contains(&r))
            .map(|x| s(x, "id").to_string())
            .ok_or_else(|| McpError(format!("Indexer „{want}“ nicht gefunden")))
    }

    fn job_line(j: &Value, i: usize) -> String {
        let pct = format!("{:.1}", f(j, "progress").unwrap_or(0.0) * 100.0).replace('.', ",");
        let status = s(j, "status");
        let mut l2 = format!("   ID {} · {} · {pct} % von {}", s(j, "id"), status_de(status), fmt_bytes(f(j, "totalBytes")));
        if status == "downloading" && f(j, "speedBps").unwrap_or(0.0) > 0.0 {
            l2 += &format!(" · {}/s · noch {}", fmt_bytes(f(j, "speedBps")), fmt_eta(f(j, "etaSec")));
        }
        if let Some(p) = f(j, "postProgress") {
            let d = s(j, "postDetail");
            l2 += &format!(" · Nachbearbeitung {} %{}", p.round(), if d.is_empty() { String::new() } else { format!(" ({d})") });
        }
        let mut parts = vec![format!("{}. {}", i + 1, s(j, "name")), l2];
        if !s(j, "message").is_empty() {
            parts.push(format!("   {}", s(j, "message")));
        }
        if !s(j, "spaceNote").is_empty() {
            parts.push(format!("   Speicher: {}", s(j, "spaceNote")));
        }
        if f(j, "failedBytes").unwrap_or(0.0) > 0.0 {
            parts.push(format!("   fehlende Artikel: {}", fmt_bytes(f(j, "failedBytes"))));
        }
        parts.join("\n")
    }

    pub fn run<'a>(&'a self, name: &'a str, a: &'a Value) -> Option<ToolFuture<'a>> {
        let known = ["search", "download", "add_nzb", "status", "history", "pause", "resume", "move_job", "remove_job", "retry", "set_speed_limit", "log", "categories"];
        if !known.contains(&name) {
            return None;
        }
        Some(Box::pin(async move { self.run_inner(name, a).await }))
    }

    async fn run_inner(&self, name: &str, a: &Value) -> Result<String, McpError> {
        let num = |k: &str| a.get(k).and_then(|v| v.as_f64().or_else(|| v.as_str().and_then(|s| s.parse().ok())));
        let flag = |k: &str| a.get(k).and_then(Value::as_bool) == Some(true);
        let text = |k: &str| a.get(k).and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()).map(str::to_string);
        match name {
            "search" => {
                let Some(q) = text("query") else { return err("query fehlt") };
                let limit = num("limit").map(|n| n.clamp(1.0, 100.0) as i64).unwrap_or(25);
                let mut p = vec![("q", q.clone()), ("limit", limit.to_string())];
                if let Some(sort) = text("sort") {
                    p.push(("sort", sort));
                }
                if let Some(age) = num("max_age_days") {
                    p.push(("maxage", (age.floor() as i64).to_string()));
                }
                if let Some(cat) = text("category") {
                    p.push(("cat", cat));
                }
                if let Some(ix) = text("indexer") {
                    p.push(("ix", self.find_indexer(&ix).await?));
                }
                let search_path = format!("/api/search?{}", query(&p));
                let (r, st) = tokio::try_join!(self.api.get(&search_path), self.api.get("/api/state"))?;
                let items = arr(&r, "items").to_vec();
                *self.last_results.lock().await = items.clone();
                let in_queue: std::collections::HashSet<String> = arr(&st, "queue").iter().map(|j| norm_name(s(j, "name"))).collect();
                let done: std::collections::HashSet<String> =
                    arr(&st, "history").iter().filter(|h| s(h, "status") == "done").map(|h| norm_name(s(h, "name"))).collect();
                let total = r.get("total").map(|t| t.to_string()).unwrap_or_else(|| items.len().to_string());
                let mut lines = vec![format!("{} von {total} Treffern für „{q}“:", items.len())];
                for (i, it) in items.iter().enumerate() {
                    let mut tags = vec![];
                    match it.get("password").and_then(Value::as_i64) {
                        Some(2) => tags.push("Passwort"),
                        Some(1) => tags.push("evtl. Passwort"),
                        _ => {}
                    }
                    let title = s(it, "title");
                    if in_queue.contains(&norm_name(title)) {
                        tags.push("schon in der Warteschlange");
                    } else if done.contains(&norm_name(title)) {
                        tags.push("schon geladen");
                    }
                    let mut meta = vec![fmt_bytes(f(it, "sizeBytes")), format!("Alter {}", fmt_age(f(it, "postedAt")))];
                    if !s(it, "category").is_empty() {
                        meta.push(s(it, "category").to_string());
                    }
                    if let Some(n) = it.get("files").filter(|v| !v.is_null()) {
                        meta.push(format!("{n} Dateien"));
                    }
                    if let Some(n) = it.get("grabs").filter(|v| !v.is_null()) {
                        meta.push(format!("{n}× geladen"));
                    }
                    if !s(it, "indexer").is_empty() {
                        meta.push(s(it, "indexer").to_string());
                    }
                    let tag = if tags.is_empty() { String::new() } else { format!(" · ⚠ {}", tags.join(", ")) };
                    lines.push(format!("{}. {title}\n   {}{tag}", i + 1, meta.join(" · ")));
                }
                for e in arr(&r, "errors") {
                    lines.push(format!("Fehler bei {}: {}", s(e, "indexer"), s(e, "message")));
                }
                if items.is_empty() && arr(&r, "errors").is_empty() {
                    lines.push("Keine Treffer.".into());
                }
                Ok(lines.join("\n"))
            }
            "download" => {
                let nums: Vec<f64> = match a.get("numbers") {
                    Some(Value::Array(v)) => v.iter().map(|x| x.as_f64().unwrap_or(f64::NAN)).collect(),
                    Some(v) => vec![v.as_f64().unwrap_or(f64::NAN)],
                    None => vec![],
                };
                let last = self.last_results.lock().await.clone();
                if last.is_empty() {
                    return err("Keine Suche vorhanden – erst „search“ aufrufen");
                }
                let paused = flag("paused");
                let mut out = vec![];
                for n in nums {
                    let it = (n.fract() == 0.0 && n >= 1.0).then(|| last.get(n as usize - 1)).flatten();
                    let Some(it) = it else {
                        out.push(format!("Nr. {n}: gibt es in der letzten Suche nicht (1–{})", last.len()));
                        continue;
                    };
                    let title = s(it, "title");
                    let body = json!({ "indexerId": it.get("indexerId"), "guid": it.get("guid"), "title": title, "paused": paused });
                    match self.api.call("POST", "/api/search/grab", Some(body), None).await {
                        Ok(r) => out.push(format!(
                            "Nr. {n}: „{title}“ ({}) ist in der Warteschlange{} – Job-ID {}",
                            fmt_bytes(f(it, "sizeBytes")),
                            if paused { " (pausiert)" } else { "" },
                            s(&r, "id")
                        )),
                        Err(e) => out.push(format!("Nr. {n}: „{title}“ – {e}")),
                    }
                }
                Ok(out.join("\n"))
            }
            "add_nzb" => {
                if let Some(path) = text("path") {
                    let p = std::path::absolute(&path).unwrap_or_else(|_| path.clone().into());
                    let is_nzb = p.extension().is_some_and(|e| e.eq_ignore_ascii_case("nzb"));
                    if !is_nzb || !p.exists() {
                        return err(format!("Keine .nzb-Datei gefunden: {}", p.display()));
                    }
                    let base = p.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
                    let mut q = vec![("name", text("name").map(|n| format!("{n}.nzb")).unwrap_or_else(|| base.clone()))];
                    if let Some(pw) = text("password") {
                        q.push(("password", pw));
                    }
                    let data = std::fs::read(&p).map_err(|e| McpError(e.to_string()))?;
                    let r = self.api.call("POST", &format!("/api/add?{}", query(&q)), None, Some(data)).await?;
                    let ids: Vec<&str> = arr(&r, "ids").iter().filter_map(Value::as_str).collect();
                    return Ok(format!("{base} hinzugefügt (Job-ID {})", ids.join(", ")));
                }
                if let Some(url) = text("url") {
                    let l = url.to_lowercase();
                    if !(l.starts_with("http://") || l.starts_with("https://")) {
                        return err("url muss mit http:// oder https:// beginnen");
                    }
                    let r = self.api.call("POST", "/api/addurl", Some(json!({ "url": url, "name": text("name") })), None).await?;
                    let ids: Vec<&str> = arr(&r, "ids").iter().filter_map(Value::as_str).collect();
                    return Ok(format!("NZB-Link hinzugefügt (Job-ID {})", ids.join(", ")));
                }
                err("path oder url angeben")
            }
            "status" => {
                let st = self.api.get("/api/state").await?;
                let speed = f(&st, "speedBps").unwrap_or(0.0);
                let paused = st.get("paused").and_then(Value::as_bool).unwrap_or(false);
                let mode = if paused { "PAUSIERT".to_string() } else if speed > 0.0 { format!("lädt mit {}/s", fmt_bytes(Some(speed))) } else { "bereit".into() };
                let limit = f(&st, "speedLimitBps").unwrap_or(0.0);
                let servers: Vec<String> = arr(&st, "servers")
                    .iter()
                    .map(|x| {
                        let en = x.get("enabled").and_then(Value::as_bool).unwrap_or(false);
                        let conn = if en { format!("{} Verb.", f(x, "activeConnections").unwrap_or(0.0)) } else { "aus".into() };
                        let e = s(x, "lastError");
                        format!("{} ({conn}{})", s(x, "name"), if e.is_empty() { String::new() } else { format!(", Fehler: {e}") })
                    })
                    .collect();
                let mut out = vec![
                    format!("NeoBinz {} – {mode}", s(&st, "version")),
                    format!(
                        "Verbleibend {} · Restzeit {} · frei {}{}",
                        fmt_bytes(f(&st, "queueBytesLeft")),
                        fmt_eta(f(&st, "etaSec")),
                        fmt_bytes(f(&st, "diskFreeBytes")),
                        if limit > 0.0 { format!(" · Limit {}/s", fmt_bytes(Some(limit))) } else { String::new() }
                    ),
                    format!("Server: {}", if servers.is_empty() { "keine".into() } else { servers.join("; ") }),
                    String::new(),
                ];
                let q = arr(&st, "queue");
                out.push(format!("Warteschlange ({}):", q.len()));
                if q.is_empty() {
                    out.push("Warteschlange ist leer.".into());
                } else {
                    out.extend(q.iter().enumerate().map(|(i, j)| Self::job_line(j, i)));
                }
                Ok(out.join("\n"))
            }
            "history" => {
                let st = self.api.get("/api/state").await?;
                let mut list = arr(&st, "history").to_vec();
                list.sort_by(|x, y| f(y, "completedAt").unwrap_or(0.0).total_cmp(&f(x, "completedAt").unwrap_or(0.0)));
                let n = num("limit").map(|n| n.clamp(1.0, 100.0) as usize).unwrap_or(15);
                list.truncate(n);
                if list.is_empty() {
                    return Ok("Verlauf ist leer.".into());
                }
                Ok(list
                    .iter()
                    .enumerate()
                    .map(|(i, h)| {
                        format!(
                            "{}. {}\n   ID {} · {} · {} · vor {} · {}\n   Ordner: {}",
                            i + 1,
                            s(h, "name"),
                            s(h, "id"),
                            if s(h, "status") == "done" { "fertig" } else { "FEHLGESCHLAGEN" },
                            fmt_bytes(f(h, "sizeBytes")),
                            fmt_age(f(h, "completedAt")),
                            s(h, "message"),
                            s(h, "path")
                        )
                    })
                    .collect::<Vec<_>>()
                    .join("\n"))
            }
            "pause" | "resume" => {
                let pause = name == "pause";
                if a.get("job").is_none_or(|v| v.is_null() || v.as_str() == Some("")) {
                    self.api.call("POST", if pause { "/api/pause" } else { "/api/resume" }, None, None).await?;
                    return Ok(if pause { "Alle Downloads pausiert." } else { "Downloads laufen weiter." }.into());
                }
                let j = self.find_job(&a["job"]).await?;
                self.api.call("POST", &format!("/api/jobs/{}/{name}", enc(s(&j, "id"))), None, None).await?;
                Ok(format!("„{}“ {}.", s(&j, "name"), if pause { "pausiert" } else { "läuft weiter" }))
            }
            "move_job" => {
                let j = self.find_job(a.get("job").unwrap_or(&Value::Null)).await?;
                let pos = num("position").unwrap_or(1.0);
                self.api.call("POST", &format!("/api/jobs/{}/move", enc(s(&j, "id"))), Some(json!({ "index": (pos - 1.0).max(0.0) })), None).await?;
                Ok(format!("„{}“ steht jetzt an Position {}.", s(&j, "name"), pos.max(1.0)))
            }
            "remove_job" => {
                let j = self.find_job(a.get("job").unwrap_or(&Value::Null)).await?;
                let del = flag("delete_files");
                self.api.call("DELETE", &format!("/api/jobs/{}{}", enc(s(&j, "id")), if del { "?files=1" } else { "" }), None, None).await?;
                Ok(format!(
                    "„{}“ entfernt{}.",
                    s(&j, "name"),
                    if del { " (geladene Teile gelöscht)" } else { " (geladene Teile bleiben liegen)" }
                ))
            }
            "retry" => {
                let id = match a.get("id") {
                    Some(Value::String(s)) => s.clone(),
                    Some(v) => v.to_string(),
                    None => String::new(),
                };
                self.api.call("POST", &format!("/api/history/{}/retry", enc(&id)), None, None).await?;
                Ok("Erneut in die Warteschlange gelegt.".into())
            }
            "set_speed_limit" => {
                let Some(mb) = num("mb_per_s").filter(|m| m.is_finite() && *m >= 0.0) else { return err("mb_per_s muss ≥ 0 sein") };
                self.api.call("POST", "/api/speedlimit", Some(json!({ "bps": (mb * 1024.0 * 1024.0).round() })), None).await?;
                Ok(if mb == 0.0 { "Limit aufgehoben.".into() } else { format!("Limit: {mb} MB/s.") })
            }
            "log" => {
                let logs = self.api.get("/api/log").await?;
                let mut list: Vec<&Value> = logs.as_array().map(|v| v.iter().collect()).unwrap_or_default();
                if flag("problems_only") {
                    list.retain(|l| s(l, "level") != "info");
                }
                if let Some(fl) = text("filter") {
                    let fl = fl.to_lowercase();
                    list.retain(|l| s(l, "msg").to_lowercase().contains(&fl));
                }
                let n = num("lines").map(|n| n.clamp(1.0, 500.0) as usize).unwrap_or(40);
                let sel = &list[list.len().saturating_sub(n)..];
                if sel.is_empty() {
                    return Ok("Keine passenden Protokollzeilen.".into());
                }
                Ok(sel
                    .iter()
                    .map(|l| {
                        let t = f(l, "time").unwrap_or(0.0) as i64;
                        let when = chrono::DateTime::from_timestamp_millis(t)
                            .map(|d| d.with_timezone(&chrono::Local).format("%-d.%-m.%Y, %H:%M:%S").to_string())
                            .unwrap_or_default();
                        let lvl = s(l, "level");
                        format!("{when} {}{}", if lvl == "info" { String::new() } else { format!("{} ", lvl.to_uppercase()) }, s(l, "msg"))
                    })
                    .collect::<Vec<_>>()
                    .join("\n"))
            }
            "categories" => {
                let q = match text("indexer") {
                    Some(ix) => format!("?ix={}", enc(&self.find_indexer(&ix).await?)),
                    None => String::new(),
                };
                let cats = self.api.get(&format!("/api/indexers/categories{q}")).await?;
                let list = cats.as_array().cloned().unwrap_or_default();
                if list.is_empty() {
                    return Ok("Kein Indexer eingerichtet oder keine Kategorien.".into());
                }
                Ok(list
                    .iter()
                    .map(|c| {
                        let subs: Vec<String> = arr(c, "subcategories").iter().map(|x| format!("   {} {}", x["id"], s(x, "name"))).collect();
                        format!("{} {}{}", c["id"], s(c, "name"), if subs.is_empty() { String::new() } else { format!("\n{}", subs.join("\n")) })
                    })
                    .collect::<Vec<_>>()
                    .join("\n"))
            }
            _ => err(format!("Unbekanntes Werkzeug: {name}")),
        }
    }
}

// ---------------------------------------------------------------- JSON-RPC
pub async fn handle(tools: &Tools, msg: &Value, version: &str) -> Option<Value> {
    let id = msg.get("id").cloned().unwrap_or(Value::Null);
    let is_request = !id.is_null();
    let reply = |result: Value| Some(json!({ "jsonrpc": "2.0", "id": id, "result": result }));
    let fail = |code: i64, message: String| Some(json!({ "jsonrpc": "2.0", "id": if is_request { id.clone() } else { Value::Null }, "error": { "code": code, "message": message } }));
    let method = msg.get("method").and_then(Value::as_str);
    if msg.get("jsonrpc").and_then(Value::as_str) != Some("2.0") || method.is_none() {
        return if is_request { fail(-32600, "Ungültige Anfrage".into()) } else { None };
    }
    let method = method.unwrap();
    let params = msg.get("params").cloned().unwrap_or(Value::Null);
    match method {
        "initialize" => reply(json!({
            "protocolVersion": params.get("protocolVersion").and_then(Value::as_str).unwrap_or(PROTOCOL_FALLBACK),
            "capabilities": { "tools": { "listChanged": false } },
            "serverInfo": { "name": "neobinz", "title": "NeoBinz", "version": version },
            "instructions": "NeoBinz ist ein Usenet-NZB-Downloader. Mit „search“ über die eingerichteten Indexer suchen, Treffer mit „download“ (Nummern aus der Suche) laden, mit „status“ Fortschritt sehen. Vor „remove_job“ mit delete_files=true beim Nutzer nachfragen.",
        })),
        "ping" => if is_request { reply(json!({})) } else { None },
        "tools/list" => reply(json!({ "tools": Tools::list() })),
        "tools/call" => {
            let name = params.get("name").and_then(Value::as_str).unwrap_or("");
            let args = params.get("arguments").cloned().unwrap_or(json!({}));
            let Some(fut) = tools.run(name, &args) else {
                return fail(-32602, format!("Unbekanntes Werkzeug: {name}"));
            };
            match fut.await {
                Ok(text) => reply(json!({ "content": [{ "type": "text", "text": text }] })),
                Err(e) => reply(json!({ "content": [{ "type": "text", "text": e.0 }], "isError": true })),
            }
        }
        m if m.starts_with("notifications/") => None,
        m => if is_request { fail(-32601, format!("Methode nicht unterstützt: {m}")) } else { None },
    }
}

/// stdio-Schleife. stdout gehört ausschließlich dem Protokoll – Meldungen gehen nach stderr.
pub async fn run_mcp_server(base: String, version: &'static str, start_app: StartFn) {
    let tools = Arc::new(Tools::new(Client::new(base, start_app)));
    let out = Arc::new(Mutex::new(tokio::io::stdout()));
    let mut lines = tokio::io::BufReader::new(tokio::io::stdin()).lines();
    let mut pending = tokio::task::JoinSet::new();
    let write = |out: Arc<Mutex<tokio::io::Stdout>>, v: Value| async move {
        let mut o = out.lock().await;
        let _ = o.write_all(format!("{v}\n").as_bytes()).await;
        let _ = o.flush().await;
    };
    while let Ok(Some(line)) = lines.next_line().await {
        if line.trim().is_empty() {
            continue;
        }
        let msg: Value = match serde_json::from_str(&line) {
            Ok(m) => m,
            Err(_) => {
                write(out.clone(), json!({ "jsonrpc": "2.0", "id": null, "error": { "code": -32700, "message": "Ungültiges JSON" } })).await;
                continue;
            }
        };
        let (tools, out) = (tools.clone(), out.clone());
        pending.spawn(async move {
            if let Some(r) = handle(&tools, &msg, version).await {
                write(out, r).await;
            }
        });
    }
    while pending.join_next().await.is_some() {}
}

/// Befehl, mit dem ein KI-Client (Claude Code, Claude Desktop …) die Schnittstelle startet.
pub fn launch_info(exe: &std::path::Path) -> Value {
    let cmd = exe.to_string_lossy().into_owned();
    let args = vec!["--mcp".to_string()];
    let q = |s: &str| if s.contains([' ', '"', '\t']) { format!("\"{}\"", s.replace('"', "\\\"")) } else { s.to_string() };
    json!({
        "command": cmd,
        "args": args,
        "claudeCode": format!("claude mcp add --scope user neobinz -- {} --mcp", q(&cmd)),
        "desktopJson": serde_json::to_string_pretty(&json!({ "mcpServers": { "neobinz": { "command": cmd, "args": args } } })).unwrap_or_default(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn formats() {
        assert_eq!(fmt_bytes(Some(1536.0)), "1,50 KB");
        assert_eq!(fmt_bytes(Some(512.0)), "512 B");
        assert_eq!(fmt_bytes(Some(15.0 * 1024.0 * 1024.0)), "15,0 MB");
        assert_eq!(fmt_bytes(None), "–");
        assert_eq!(fmt_eta(Some(3700.0)), "1 Std. 1 Min.");
        assert_eq!(fmt_eta(Some(10.0)), "1 Min.");
        assert_eq!(norm_name("My_Film - 2024.nzb"), "my.film.2024");
    }

    #[tokio::test]
    async fn protocol_basics() {
        let tools = Tools::new(Client::new("http://127.0.0.1:1".into(), Arc::new(|| {})));
        let r = handle(&tools, &json!({"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26"}}), "9.9.9").await.unwrap();
        assert_eq!(r["result"]["protocolVersion"], "2025-03-26");
        assert_eq!(r["result"]["serverInfo"]["version"], "9.9.9");
        let r = handle(&tools, &json!({"jsonrpc":"2.0","id":2,"method":"tools/list"}), "x").await.unwrap();
        assert_eq!(r["result"]["tools"].as_array().unwrap().len(), 13);
        assert!(handle(&tools, &json!({"jsonrpc":"2.0","method":"notifications/initialized"}), "x").await.is_none());
        let r = handle(&tools, &json!({"jsonrpc":"2.0","id":3,"method":"nope"}), "x").await.unwrap();
        assert_eq!(r["error"]["code"], -32601);
        let r = handle(&tools, &json!({"jsonrpc":"2.0","id":4,"method":"tools/call","params":{"name":"zzz"}}), "x").await.unwrap();
        assert_eq!(r["error"]["code"], -32602);
        let r = handle(&tools, &json!({"jsonrpc":"2.0","id":5,"method":"tools/call","params":{"name":"download","arguments":{"numbers":[1]}}}), "x").await.unwrap();
        assert_eq!(r["result"]["isError"], true);
    }
}
