//! Konfiguration laden, prüfen und atomar speichern (kompatibel zu config.json der Node-Ausgabe).
use crate::types::*;
use crate::util::new_id;
use serde_json::Value;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, LazyLock, Mutex};

fn home_dir() -> PathBuf {
    #[cfg(windows)]
    {
        if let Some(p) = std::env::var_os("USERPROFILE") {
            return PathBuf::from(p);
        }
    }
    std::env::var_os("HOME").map(PathBuf::from).unwrap_or_else(|| PathBuf::from("."))
}

pub fn home() -> PathBuf {
    home_dir()
}

/// Datenordner: NEOBINZ_HOME, sonst %APPDATA%\NeoBinz bzw. ~/.config/neobinz
pub fn data_dir() -> PathBuf {
    if let Some(p) = std::env::var_os("NEOBINZ_HOME").filter(|p| !p.is_empty()) {
        return PathBuf::from(p);
    }
    #[cfg(windows)]
    {
        let base = std::env::var_os("APPDATA")
            .map(PathBuf::from)
            .unwrap_or_else(|| home_dir().join("AppData").join("Roaming"));
        base.join("NeoBinz")
    }
    #[cfg(not(windows))]
    {
        let base = std::env::var_os("XDG_CONFIG_HOME")
            .filter(|p| !p.is_empty())
            .map(PathBuf::from)
            .unwrap_or_else(|| home_dir().join(".config"));
        base.join("neobinz")
    }
}

pub fn random_hex(bytes: usize) -> String {
    let mut b = vec![0u8; bytes];
    rand::fill(&mut b[..]);
    hex::encode(b)
}

pub fn default_config() -> Config {
    let base = home_dir().join("Downloads").join("NeoBinz");
    Config {
        servers: vec![],
        indexers: vec![],
        download_dir: base.join("unfertig").to_string_lossy().into_owned(),
        complete_dir: base.join("fertig").to_string_lossy().into_owned(),
        watch_dir: String::new(),
        speed_limit_bps: 0,
        min_free_space_mb: 1024,
        post: PostConfig {
            par2: true,
            extract: true,
            delete_archives: true,
            delete_par2: true,
            cleanup_all: false,
            strip_root_folder: false,
            script: String::new(),
        },
        tools: ToolPaths::default(),
        nzblnk: NzblnkConfig::default(),
        ui: UiConfig {
            language: "de".into(),
            theme: "auto".into(),
            host: "127.0.0.1".into(),
            port: 6790,
            api_key: random_hex(16),
            open_window: true,
            auto_update: true,
        },
    }
}

/// Zahl wie JavaScripts Number(v): Zahl, numerischer String, bool; sonst None.
fn num(v: Option<&Value>) -> Option<f64> {
    match v? {
        Value::Number(n) => n.as_f64(),
        Value::String(s) => {
            let t = s.trim();
            if t.is_empty() { Some(0.0) } else { t.parse::<f64>().ok() }
        }
        Value::Bool(b) => Some(if *b { 1.0 } else { 0.0 }),
        Value::Null => Some(0.0),
        _ => None,
    }
}

pub fn clamp_int(v: Option<&Value>, min: i64, max: i64, def: i64) -> i64 {
    match num(v) {
        Some(n) if n.is_finite() => (n.round() as i64).clamp(min, max),
        _ => def,
    }
}

fn s_or(v: Option<&Value>, d: &str) -> String {
    match v {
        Some(Value::String(s)) => s.clone(),
        _ => d.to_string(),
    }
}

/// String(v ?? d) wie in JS (Zahlen/Bools als Text).
fn js_string(v: Option<&Value>, d: &str) -> String {
    match v {
        None | Some(Value::Null) => d.to_string(),
        Some(Value::String(s)) => s.clone(),
        Some(Value::Number(n)) => n.to_string(),
        Some(Value::Bool(b)) => b.to_string(),
        Some(other) => other.to_string(),
    }
}

fn b_or(v: Option<&Value>, d: bool) -> bool {
    match v {
        Some(Value::Bool(b)) => *b,
        _ => d,
    }
}

fn not_false(v: Option<&Value>) -> bool {
    !matches!(v, Some(Value::Bool(false)))
}

fn truncate_chars(s: &str, n: usize) -> String {
    s.chars().take(n).collect()
}

fn id_or_new(v: Option<&Value>) -> String {
    match v {
        Some(Value::String(s)) if !s.is_empty() => s.clone(),
        _ => new_id(),
    }
}

pub fn normalize_indexer(s: &Value) -> IndexerConfig {
    let g = |k: &str| s.get(k);
    // "treasuremaps" = Indexer mit REST-API v1 (die Kennung bleibt, damit vorhandene Einstellungen weiter gelten)
    let kind = if g("type").and_then(Value::as_str) == Some("newznab") { "newznab" } else { "treasuremaps" };
    let mut url = js_string(g("url"), "").trim().to_string();
    if !url.is_empty() {
        let l = url.to_ascii_lowercase();
        if !(l.starts_with("http://") || l.starts_with("https://")) {
            url = format!("https://{url}");
        }
    }
    let mut name = truncate_chars(js_string(g("name"), "").trim(), 100);
    if name.is_empty() {
        name = "Indexer".into();
    }
    IndexerConfig {
        id: id_or_new(g("id")),
        name,
        kind: kind.into(),
        url,
        api_key: js_string(g("apiKey"), "").trim().to_string(),
        enabled: not_false(g("enabled")),
    }
}

pub fn normalize_server(s: &Value) -> ServerConfig {
    let g = |k: &str| s.get(k);
    let ssl = not_false(g("ssl"));
    let name_src = match g("name") {
        Some(v) if !v.is_null() => js_string(Some(v), ""),
        _ => js_string(g("host"), "Server"),
    };
    ServerConfig {
        id: id_or_new(g("id")),
        name: truncate_chars(&name_src, 100),
        host: js_string(g("host"), "").trim().to_string(),
        port: clamp_int(g("port"), 1, 65535, if ssl { 563 } else { 119 }) as u16,
        ssl,
        reject_unauthorized: not_false(g("rejectUnauthorized")),
        username: js_string(g("username"), ""),
        password: js_string(g("password"), ""),
        connections: clamp_int(g("connections"), 1, 100, 10) as u32,
        priority: clamp_int(g("priority"), 0, 99, 0) as u32,
        enabled: not_false(g("enabled")),
    }
}

fn valid_api_key(s: &str) -> bool {
    (16..=64).contains(&s.len()) && s.bytes().all(|b| b.is_ascii_alphanumeric())
}

/// Führt eine (teilweise) Konfiguration mit den Standardwerten zusammen und prüft Werte.
pub fn normalize_config(input: &Value, base: &Config) -> Config {
    let empty = Value::Object(Default::default());
    let c = if input.is_object() { input } else { &empty };
    let g = |k: &str| c.get(k);
    let post = g("post").unwrap_or(&Value::Null);
    let tools = g("tools").unwrap_or(&Value::Null);
    let nzblnk = g("nzblnk").unwrap_or(&Value::Null);
    let ui = g("ui").unwrap_or(&Value::Null);
    let non_empty = |v: String, d: &str| if v.is_empty() { d.to_string() } else { v };
    Config {
        servers: match g("servers") {
            Some(Value::Array(a)) => a.iter().map(normalize_server).filter(|s| !s.host.is_empty()).collect(),
            _ => base.servers.clone(),
        },
        indexers: match g("indexers") {
            Some(Value::Array(a)) => a.iter().map(normalize_indexer).collect(),
            _ => base.indexers.clone(),
        },
        download_dir: non_empty(s_or(g("downloadDir"), &base.download_dir), &base.download_dir),
        complete_dir: non_empty(s_or(g("completeDir"), &base.complete_dir), &base.complete_dir),
        watch_dir: s_or(g("watchDir"), &base.watch_dir),
        speed_limit_bps: clamp_int(g("speedLimitBps"), 0, 9_007_199_254_740_991, base.speed_limit_bps as i64) as u64,
        min_free_space_mb: clamp_int(g("minFreeSpaceMB"), 0, 10_000_000, base.min_free_space_mb as i64) as u64,
        post: PostConfig {
            par2: b_or(post.get("par2"), base.post.par2),
            extract: b_or(post.get("extract"), base.post.extract),
            delete_archives: b_or(post.get("deleteArchives"), base.post.delete_archives),
            delete_par2: b_or(post.get("deletePar2"), base.post.delete_par2),
            cleanup_all: b_or(post.get("cleanupAll"), base.post.cleanup_all),
            strip_root_folder: b_or(post.get("stripRootFolder"), base.post.strip_root_folder),
            script: s_or(post.get("script"), &base.post.script),
        },
        tools: ToolPaths {
            par2: s_or(tools.get("par2"), &base.tools.par2),
            seven_zip: s_or(tools.get("sevenZip"), &base.tools.seven_zip),
            unrar: s_or(tools.get("unrar"), &base.tools.unrar),
        },
        nzblnk: NzblnkConfig {
            nzbindex: b_or(nzblnk.get("nzbindex"), base.nzblnk.nzbindex),
            nzbking: b_or(nzblnk.get("nzbking"), base.nzblnk.nzbking),
            binsearch: b_or(nzblnk.get("binsearch"), base.nzblnk.binsearch),
            direct: b_or(nzblnk.get("direct"), base.nzblnk.direct),
        },
        ui: UiConfig {
            language: match ui.get("language").and_then(Value::as_str) {
                Some("en") => "en".into(),
                Some("de") => "de".into(),
                _ => base.ui.language.clone(),
            },
            theme: match ui.get("theme").and_then(Value::as_str) {
                Some(t @ ("auto" | "light" | "dark")) => t.into(),
                _ => base.ui.theme.clone(),
            },
            host: non_empty(s_or(ui.get("host"), &base.ui.host), "127.0.0.1"),
            port: clamp_int(ui.get("port"), 1, 65535, base.ui.port as i64) as u16,
            api_key: match ui.get("apiKey").and_then(Value::as_str) {
                Some(k) if valid_api_key(k) => k.to_string(),
                _ => base.ui.api_key.clone(),
            },
            open_window: b_or(ui.get("openWindow"), base.ui.open_window),
            auto_update: b_or(ui.get("autoUpdate"), base.ui.auto_update),
        },
    }
}

pub fn config_path() -> PathBuf {
    data_dir().join("config.json")
}

fn bak_path(p: &Path) -> PathBuf {
    PathBuf::from(format!("{}.bak", p.display()))
}

fn read_config_value(p: &Path) -> Option<Value> {
    std::fs::read_to_string(p).ok().and_then(|t| serde_json::from_str::<Value>(&t).ok())
}

/// Gibt es schon eine Konfiguration (`config.json` oder eine lesbare `config.json.bak`)?
/// Nur ohne beide ist es ein „erster Start“ (Alt.Binz-Import).
pub fn config_exists() -> bool {
    let p = config_path();
    p.exists() || read_config_value(&bak_path(&p)).is_some()
}

/// Lädt die Konfiguration; legt sie bei Bedarf an. Kaputte Dateien werden gesichert, nicht still überschrieben.
/// Fehlt `config.json`, aber `config.json.bak` ist lesbar, wird die Sicherung verwendet (und nichts überschrieben).
pub fn load_config() -> Config {
    let p = config_path();
    let base = default_config();
    if !p.exists() {
        if let Some(v) = read_config_value(&bak_path(&p)) {
            return normalize_config(&v, &base);
        }
        let _ = save_config(&base);
        return base;
    }
    let parsed = std::fs::read_to_string(&p).ok().and_then(|t| serde_json::from_str::<Value>(&t).ok());
    if let Some(v) = parsed {
        return normalize_config(&v, &base);
    }
    let kaputt = PathBuf::from(format!("{}.kaputt", p.display()));
    let _ = std::fs::copy(&p, &kaputt);
    let bak = PathBuf::from(format!("{}.bak", p.display()));
    match std::fs::read_to_string(&bak).ok().and_then(|t| serde_json::from_str::<Value>(&t).ok()) {
        Some(v) => normalize_config(&v, &base),
        None => base,
    }
}

static WRITE_LOCKS: LazyLock<Mutex<HashMap<String, Arc<Mutex<()>>>>> = LazyLock::new(|| Mutex::new(HashMap::new()));
static TMP_SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

/// tmp-Dateien, die sich nach einem Fehler nicht löschen ließen (z. B. Ordner gerade schreibgeschützt)
static TMP_LEFT: Mutex<Vec<PathBuf>> = Mutex::new(Vec::new());

/// Nach einem Schreibversuch: bei Fehlern die tmp-Datei löschen, nach einem Erfolg liegen gebliebene nachholen.
fn finish_tmp(tmp: &Path, ok: bool) {
    let mut left = TMP_LEFT.lock().unwrap();
    if !ok {
        left.push(tmp.to_path_buf());
    }
    left.retain(|p| std::fs::remove_file(p).is_err_and(|e| e.kind() != std::io::ErrorKind::NotFound));
}

/// Atomar schreiben (tmp + rename), vorherige Version als .bak behalten.
/// Schreibvorgänge auf dieselbe Datei laufen nacheinander.
pub fn write_json_atomic<T: serde::Serialize + ?Sized>(p: &Path, data: &T) -> std::io::Result<()> {
    let text = serde_json::to_string_pretty(data).map_err(std::io::Error::other)?;
    write_text_atomic(p, &text)
}

pub fn write_text_atomic(p: &Path, text: &str) -> std::io::Result<()> {
    let key = p.to_string_lossy().to_lowercase();
    let lock = {
        let mut m = WRITE_LOCKS.lock().unwrap();
        m.entry(key).or_insert_with(|| Arc::new(Mutex::new(()))).clone()
    };
    let _g = lock.lock().unwrap();
    if let Some(dir) = p.parent() {
        std::fs::create_dir_all(dir)?;
    }
    let seq = TMP_SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed) + 1;
    let tmp = PathBuf::from(format!("{}.{}.{}.tmp", p.display(), std::process::id(), seq));
    let bak = PathBuf::from(format!("{}.bak", p.display()));
    let res = (|| -> std::io::Result<()> {
        {
            use std::io::Write;
            let mut f = std::fs::File::create(&tmp)?;
            f.write_all(text.as_bytes())?;
            f.sync_all()?;
        }
        // vorige Version als .bak behalten – per rename, nicht copy (copy kann bei voller Platte die Sicherung kürzen)
        let moved = if p.exists() {
            std::fs::rename(p, &bak)?;
            true
        } else {
            false
        };
        if let Err(e) = std::fs::rename(&tmp, p) {
            if moved {
                let _ = std::fs::rename(&bak, p);
            }
            return Err(e);
        }
        if let Some(dir) = p.parent() {
            sync_dir(dir);
        }
        Ok(())
    })();
    finish_tmp(&tmp, res.is_ok());
    res
}

/// Datei sicher schreiben: tmp-Datei, fsync, rename, unter Unix danach fsync des Ordners
/// (übersteht auch einen Stromausfall). Ohne .bak – gedacht für neue Dateien wie `nzb/<id>.nzb`.
pub fn write_file_durable(p: &Path, data: &[u8]) -> std::io::Result<()> {
    let dir = p.parent().unwrap_or(Path::new("."));
    std::fs::create_dir_all(dir)?;
    let seq = TMP_SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed) + 1;
    let tmp = PathBuf::from(format!("{}.{}.{}.tmp", p.display(), std::process::id(), seq));
    let res = (|| -> std::io::Result<()> {
        {
            use std::io::Write;
            let mut f = std::fs::File::create(&tmp)?;
            f.write_all(data)?;
            f.sync_all()?;
        }
        std::fs::rename(&tmp, p)?;
        sync_dir(dir);
        Ok(())
    })();
    finish_tmp(&tmp, res.is_ok());
    res
}

/// fsync des Ordners, damit ein rename einen Stromausfall übersteht (nur Unix; Windows kann das nicht).
pub fn sync_dir(dir: &Path) {
    #[cfg(unix)]
    if let Ok(f) = std::fs::File::open(dir) {
        let _ = f.sync_all();
    }
    #[cfg(not(unix))]
    let _ = dir;
}

/// Ist `name` ein Rest von [`write_text_atomic`] bzw. [`write_file_durable`] (`<name>.json|.nzb.<pid>.<seq>.tmp`)?
fn is_atomic_tmp(name: &str) -> bool {
    let Some(rest) = name.strip_suffix(".tmp") else { return false };
    let mut it = rest.rsplitn(3, '.');
    let (Some(seq), Some(pid), Some(base)) = (it.next(), it.next(), it.next()) else { return false };
    let digits = |x: &str| !x.is_empty() && x.bytes().all(|b| b.is_ascii_digit());
    let base = base.to_ascii_lowercase();
    digits(seq) && digits(pid) && ((base.len() > 5 && base.ends_with(".json")) || (base.len() > 4 && base.ends_with(".nzb")))
}

/// Löscht im Ordner `dir` übrig gebliebene tmp-Dateien von [`write_text_atomic`] (z. B. nach einem
/// Absturz). Gibt die Anzahl gelöschter Dateien zurück.
pub fn cleanup_tmp_files(dir: &Path) -> usize {
    let Ok(rd) = std::fs::read_dir(dir) else { return 0 };
    rd.flatten()
        .filter(|e| e.file_type().is_ok_and(|t| t.is_file()) && is_atomic_tmp(&e.file_name().to_string_lossy()))
        .filter(|e| std::fs::remove_file(e.path()).is_ok())
        .count()
}

pub fn save_config(c: &Config) -> std::io::Result<()> {
    write_json_atomic(&config_path(), c)
}

/// JSON-Datei lesen; bei Fehlern die .bak versuchen.
pub fn read_json(p: &Path) -> Option<Value> {
    let read = |q: &Path| std::fs::read_to_string(q).ok().and_then(|t| serde_json::from_str::<Value>(&t).ok());
    read(p).or_else(|| read(Path::new(&format!("{}.bak", p.display()))))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn normalizes_partial_config() {
        let base = default_config();
        let c = normalize_config(
            &json!({"servers":[{"host":" news.example.com ","ssl":false,"connections":500},{"host":""}],
                    "speedLimitBps":"1000","ui":{"language":"en","port":99999,"apiKey":"short"},
                    "post":{"extract":false}}),
            &base,
        );
        assert_eq!(c.servers.len(), 1);
        let s = &c.servers[0];
        assert_eq!(s.host, "news.example.com");
        assert_eq!(s.port, 119);
        assert_eq!(s.connections, 100);
        assert!(s.reject_unauthorized && s.enabled);
        assert_eq!(c.speed_limit_bps, 1000);
        assert_eq!(c.ui.language, "en");
        assert_eq!(c.ui.port, 65535);
        assert_eq!(c.ui.api_key, base.ui.api_key);
        assert!(!c.post.extract && c.post.par2);
    }

    #[cfg(unix)]
    #[test]
    fn stuck_tmp_file_is_removed_after_the_next_write() {
        use std::os::unix::fs::PermissionsExt;
        let d = tempfile::tempdir().unwrap();
        let mode = |m| std::fs::set_permissions(d.path(), std::fs::Permissions::from_mode(m)).unwrap();
        let tmp = d.path().join("history.json.1.2.tmp");
        std::fs::write(&tmp, "{").unwrap();
        mode(0o555);
        finish_tmp(&tmp, false);
        mode(0o755);
        write_text_atomic(&d.path().join("queue.json"), "{}").unwrap();
        assert!(!tmp.exists());
    }

    #[test]
    fn auto_update_is_on_until_switched_off() {
        let base = default_config();
        assert!(normalize_config(&json!({"ui":{"language":"en"}}), &base).ui.auto_update);
        let off = normalize_config(&json!({"ui":{"autoUpdate":false}}), &base);
        assert!(!off.ui.auto_update);
        assert!(!normalize_config(&json!({"ui":{"theme":"dark"}}), &off).ui.auto_update);
    }

    #[test]
    fn theme_defaults_to_system_and_ignores_unknown_values() {
        let base = default_config();
        assert_eq!(normalize_config(&json!({"ui":{"language":"en"}}), &base).ui.theme, "auto");
        let dark = normalize_config(&json!({"ui":{"theme":"dark"}}), &base);
        assert_eq!(dark.ui.theme, "dark");
        assert_eq!(Config { ui: base.ui.clone(), ..dark.clone() }, base, "sonst bleibt alles gleich");
        assert_eq!(normalize_config(&json!({"ui":{"theme":"rosa"}}), &dark).ui.theme, "dark");
    }

    #[test]
    fn indexer_defaults() {
        let i = normalize_indexer(&json!({"url":"example.org","type":"newznab"}));
        assert_eq!(i.url, "https://example.org");
        assert_eq!(i.name, "Indexer");
        let t = normalize_indexer(&json!({}));
        assert_eq!(t.url, "");
        assert_eq!(t.name, "Indexer");
        assert_eq!(t.kind, "treasuremaps");
    }

    #[test]
    fn json_roundtrip_is_camel_case() {
        let c = default_config();
        let v = serde_json::to_value(&c).unwrap();
        assert!(v.get("downloadDir").is_some());
        assert!(v.get("minFreeSpaceMB").is_some());
        assert!(v["ui"].get("openWindow").is_some());
        assert_eq!(normalize_config(&v, &default_config()), c);
    }

    #[test]
    fn atomic_write_keeps_backup() {
        let d = tempfile::tempdir().unwrap();
        let p = d.path().join("x.json");
        write_json_atomic(&p, &json!({"a":1})).unwrap();
        write_json_atomic(&p, &json!({"a":2})).unwrap();
        assert_eq!(read_json(&p).unwrap()["a"], 2);
        assert_eq!(read_json(&d.path().join("x.json.bak")).unwrap()["a"], 1);
        std::thread::scope(|s| {
            for i in 0..8 {
                let p = p.clone();
                s.spawn(move || write_json_atomic(&p, &json!({"i":i})).unwrap());
            }
        });
        assert!(read_json(&p).unwrap().get("i").is_some());
        let tmps = std::fs::read_dir(d.path()).unwrap().flatten().filter(|e| e.file_name().to_string_lossy().ends_with(".tmp")).count();
        assert_eq!(tmps, 0, "keine tmp-Reste");
    }

    #[cfg(unix)]
    #[test]
    fn atomic_write_fehler_laesst_keine_tmp() {
        use std::os::unix::fs::PermissionsExt;
        let d = tempfile::tempdir().unwrap();
        let p = d.path().join("q.json");
        write_json_atomic(&p, &json!({"a":1})).unwrap();
        // Ziel ist ein Ordner: tmp lässt sich schreiben, aber rename(p, p.bak) / rename(tmp, p) schlägt fehl
        let sub = d.path().join("sub.json");
        std::fs::create_dir(&sub).unwrap();
        std::fs::write(sub.join("x"), "x").unwrap();
        std::fs::create_dir(d.path().join("sub.json.bak")).unwrap();
        std::fs::write(d.path().join("sub.json.bak").join("y"), "y").unwrap();
        assert!(write_json_atomic(&sub, &json!({"b":2})).is_err());
        // schreibgeschützter Ordner: tmp lässt sich gar nicht anlegen
        std::fs::set_permissions(d.path(), std::fs::Permissions::from_mode(0o555)).unwrap();
        let ro = write_json_atomic(&p, &json!({"a":2}));
        std::fs::set_permissions(d.path(), std::fs::Permissions::from_mode(0o755)).unwrap();
        if ro.is_ok() {
            eprintln!("läuft als root – Rechteprüfung übersprungen");
        }
        let tmps: Vec<String> =
            std::fs::read_dir(d.path()).unwrap().flatten().map(|e| e.file_name().to_string_lossy().into_owned()).filter(|n| n.ends_with(".tmp")).collect();
        assert!(tmps.is_empty(), "tmp-Reste: {tmps:?}");
        assert_eq!(read_json(&p).unwrap()["a"], if ro.is_ok() { 2 } else { 1 }, "alte Fassung bleibt lesbar");
    }

    #[test]
    fn tmp_reste_beim_start_entfernt() {
        let d = tempfile::tempdir().unwrap();
        for n in ["queue.json.1234.7.tmp", "history.json.99.1.tmp", "config.json.5.12.tmp"] {
            std::fs::write(d.path().join(n), "{").unwrap();
        }
        for n in ["queue.json", "fremd.tmp", "queue.json.abc.1.tmp", "notiz.txt.1.2.tmp", ".json.1.2.tmp"] {
            std::fs::write(d.path().join(n), "x").unwrap();
        }
        assert_eq!(cleanup_tmp_files(d.path()), 3);
        let mut left: Vec<String> = std::fs::read_dir(d.path()).unwrap().flatten().map(|e| e.file_name().to_string_lossy().into_owned()).collect();
        left.sort();
        assert_eq!(left, [".json.1.2.tmp", "fremd.tmp", "notiz.txt.1.2.tmp", "queue.json", "queue.json.abc.1.tmp"]);
    }

    #[test]
    fn nzb_kopie_sicher_geschrieben() {
        let d = tempfile::tempdir().unwrap();
        let p = d.path().join("nzb").join("0123456789ab.nzb");
        write_file_durable(&p, b"<nzb/>").unwrap();
        assert_eq!(std::fs::read(&p).unwrap(), b"<nzb/>");
        let left: Vec<String> = std::fs::read_dir(d.path().join("nzb")).unwrap().flatten().map(|e| e.file_name().to_string_lossy().into_owned()).collect();
        assert_eq!(left, ["0123456789ab.nzb"]);
        // Rest eines Absturzes wird beim Start aufgeräumt
        std::fs::write(d.path().join("nzb").join("0123456789ab.nzb.42.1.tmp"), "x").unwrap();
        assert_eq!(cleanup_tmp_files(&d.path().join("nzb")), 1);
        assert!(p.exists());
    }
}
