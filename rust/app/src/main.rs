// NeoBinz – Einstiegspunkt.
//   neobinz                    Dienst starten (+ App-Fenster)
//   neobinz datei.nzb ...      NZBs hinzufügen (an laufende Instanz oder neu starten)
//   neobinz --no-window        ohne Fenster (Server/Headless, z. B. Linux-Server)
//   neobinz --register         .nzb-Dateien mit NeoBinz verknüpfen
//   neobinz --mcp              MCP-Server (stdio) für KI-Assistenten wie Claude
//   neobinz --nzblnk <link>    NZB zu einem nzblnk:-Link suchen und laden
#![cfg_attr(windows, windows_subsystem = "windows")]

mod compat;
mod engine;
mod http;
mod lock;
mod mcp;
mod nzblnk;
mod platform;
mod server;
mod stats;
mod transfer;
mod updater;
mod views;

use engine::{Engine, VERSION};
use nb_core::config::{config_exists, config_path, data_dir, default_config, load_config, save_config};
use nb_core::Config;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

fn base_url(cfg: &Config) -> String {
    let h = if cfg.ui.host == "0.0.0.0" || cfg.ui.host == "::" { "127.0.0.1" } else { cfg.ui.host.as_str() };
    if h.contains(':') { format!("http://[{h}]:{}", cfg.ui.port) } else { format!("http://{h}:{}", cfg.ui.port) }
}

fn exe_path() -> PathBuf {
    std::env::current_exe().ok().and_then(|p| p.canonicalize().ok().or(Some(p))).map(strip_verbatim).unwrap_or_else(|| PathBuf::from("neobinz"))
}

/// \\?\C:\… → C:\… (lesbarer, und so mögen es Registry und Verknüpfungen)
fn strip_verbatim(p: PathBuf) -> PathBuf {
    let s = p.to_string_lossy();
    match s.strip_prefix(r"\\?\") {
        Some(rest) if !rest.starts_with("UNC\\") => PathBuf::from(rest),
        _ => p,
    }
}

/// Programmordner: dort liegt tools\ (Windows-Installation) bzw. /opt/neobinz.
fn app_dir() -> PathBuf {
    exe_path().parent().map(Path::to_path_buf).unwrap_or_else(|| PathBuf::from("."))
}

/// Kompletter Start ohne Fenster, Server und eigene Daten: Damit prüft der Updater eine neue Version, bevor er sie behält.
async fn update_probe(mut cfg: Config) -> bool {
    cfg.servers.clear();
    cfg.watch_dir.clear();
    let dir = data_dir();
    cfg.download_dir = dir.join("a").to_string_lossy().into_owned();
    cfg.complete_dir = dir.join("b").to_string_lossy().into_owned();
    cfg.ui.host = "127.0.0.1".into();
    let Ok(listener) = tokio::net::TcpListener::bind("127.0.0.1:0").await else { return false };
    let Ok(addr) = listener.local_addr() else { return false };
    cfg.ui.port = addr.port();
    let engine = Engine::new(cfg.clone(), app_dir());
    if engine.start().await.is_err() {
        return false;
    }
    let ctx = server::Ctx::new(engine.clone(), exe_path(), updater::Updater::idle());
    tokio::spawn(async move { axum::serve(listener, server::router(ctx)).await });
    let ok = ping(&cfg).await;
    engine.stop().await;
    ok
}

/// Startfehler ausgeben, in startfehler.txt ablegen und (mit Fenster) anzeigen.
fn fatal(msg: &str, show: bool) -> ! {
    let _ = std::fs::create_dir_all(data_dir());
    let _ = std::fs::write(data_dir().join("startfehler.txt"), msg);
    if show {
        platform::message_box(msg);
    } else {
        eprintln!("{msg}");
    }
    std::process::exit(1)
}

async fn ping_info(cfg: &Config) -> Option<usize> {
    let c = http::local_client(Duration::from_millis(1500));
    let j: serde_json::Value = c.get(format!("{}/api/ping", base_url(cfg))).send().await.ok()?.json().await.ok()?;
    (j.get("app").and_then(|a| a.as_str()) == Some("neobinz")).then(|| j.get("windows").and_then(|w| w.as_u64()).unwrap_or(0) as usize)
}

async fn ping(cfg: &Config) -> bool {
    ping_info(cfg).await.is_some()
}

async fn send_files(cfg: &Config, files: &[PathBuf]) {
    let c = http::local_client(Duration::from_secs(120));
    for f in files {
        let name = f.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
        let data = match std::fs::read(f) {
            Ok(d) => d,
            Err(e) => {
                eprintln!("{}: {e}", f.display());
                continue;
            }
        };
        let url = format!("{}/api/add?name={}", base_url(cfg), percent_encoding::utf8_percent_encode(&name, percent_encoding::NON_ALPHANUMERIC));
        match c.post(url).header("X-NeoBinz", "1").header("Content-Type", "application/x-nzb").body(data).send().await {
            Ok(r) if r.status().is_success() => println!("Hinzugefügt: {}", f.display()),
            Ok(r) => {
                let s = r.status().as_u16();
                let e = r.json::<serde_json::Value>().await.ok().and_then(|j| j.get("error").and_then(|e| e.as_str()).map(str::to_string));
                eprintln!("{}: {}", f.display(), e.unwrap_or_else(|| s.to_string()));
            }
            Err(e) => eprintln!("{}: {e}", f.display()),
        }
    }
}

/// Es läuft schon eine Instanz: Dateien und Link übergeben und das vorhandene Fenster nach vorne holen –
/// ein neues Fenster gibt es nur, wenn keins offen ist.
async fn hand_over(cfg: &Config, files: &[PathBuf], link: Option<&str>, no_window: bool) {
    if let Some(l) = link
        && let Err(e) = send_link(cfg, l).await
    {
        link_failed(&e, no_window);
        std::process::exit(1);
    }
    if !files.is_empty() {
        send_files(cfg, files).await;
    }
    if no_window {
        return;
    }
    match ping_info(cfg).await {
        Some(n) if n > 0 => {
            if !platform::bring_window_to_front() {
                let c = http::local_client(Duration::from_millis(1500));
                let _ = c.post(format!("{}/api/focus", base_url(cfg))).header("X-NeoBinz", "1").send().await;
            }
        }
        _ => platform::open_window(&base_url(cfg), &data_dir().join("fenster"), &cfg.ui.theme),
    }
}

fn port_opt(v: &Option<String>) -> Option<u16> {
    v.as_deref().and_then(|p| p.parse::<u16>().ok()).filter(|p| *p > 0)
}

/// Übergibt einen nzblnk:-Link an die laufende Instanz.
async fn send_link(cfg: &Config, link: &str) -> Result<(), String> {
    let c = http::local_client(Duration::from_secs(15));
    let r = c
        .post(format!("{}/api/nzblnk", base_url(cfg)))
        .header("X-NeoBinz", "1")
        .json(&serde_json::json!({ "link": link }))
        .send()
        .await
        .map_err(|e| format!("NeoBinz antwortet nicht: {}", e.without_url()))?;
    if r.status().is_success() {
        return Ok(());
    }
    let code = r.status().as_u16();
    let e = r.json::<serde_json::Value>().await.ok().and_then(|j| j.get("error").and_then(|e| e.as_str()).map(str::to_string));
    Err(e.unwrap_or_else(|| format!("HTTP {code}")))
}

/// Meldung zu einem Link, der nicht verarbeitet werden konnte.
fn link_failed(msg: &str, no_window: bool) {
    let text = format!("Der NZB-Link konnte nicht verarbeitet werden:\n{msg}");
    if no_window { eprintln!("{text}") } else { platform::message_box(&text) }
}

/// Protokoll zusätzlich in Datei (für Fehlersuche, max. ~5 MB mit einer Vorgängerdatei).
fn spawn_log_file(engine: &Engine) {
    let mut rx = engine.subscribe();
    let path = data_dir().join("neobinz.log");
    tokio::spawn(async move {
        use std::io::Write;
        let mut size = std::fs::metadata(&path).map(|m| m.len()).unwrap_or(0);
        loop {
            match rx.recv().await {
                Ok(engine::Event::Log(e)) => {
                    let when = chrono::DateTime::from_timestamp_millis(e.time).map(|d| d.format("%Y-%m-%dT%H:%M:%S%.3fZ").to_string()).unwrap_or_default();
                    let line = format!("{when} {} {}\n", e.level.to_uppercase(), e.msg);
                    size += line.len() as u64;
                    if size > 5 * 1024 * 1024 {
                        size = 0;
                        let _ = std::fs::rename(&path, path.with_extension("log.1"));
                    }
                    if let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).open(&path) {
                        let _ = f.write_all(line.as_bytes());
                    }
                }
                Ok(_) => {}
                Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => continue,
                Err(_) => break,
            }
        }
    });
}

fn help() -> String {
    format!(
        "NeoBinz {VERSION}\n\nneobinz [datei.nzb ...] [--no-window] [--nzblnk <link>] [--register] [--mcp] [--data <ordner>] [--port <port>]\n"
    )
}

fn main() {
    let mut argv: Vec<String> = std::env::args().skip(1).collect();
    let started_with = argv.clone();
    let has = |a: &[String], f: &str| a.iter().any(|x| x == f);
    if has(&argv, "--version") || has(&argv, "-V") || has(&argv, "--help") || has(&argv, "-h") || has(&argv, "--register") {
        platform::attach_console();
    }
    if has(&argv, "--version") || has(&argv, "-V") {
        println!("{VERSION}");
        return;
    }
    if has(&argv, "--help") || has(&argv, "-h") {
        println!("{}", help());
        return;
    }
    if has(&argv, "--update-probe") {
        let dir = std::env::temp_dir().join(format!("neobinz-probe-{}", nb_core::config::random_hex(8)));
        // SAFETY: vor dem Start weiterer Threads
        unsafe { std::env::set_var("NEOBINZ_HOME", &dir) };
        #[cfg(feature = "update-test")]
        assert!(option_env!("NEOBINZ_TEST_CRASH") != Some("probe"), "Testbau: startet nicht");
        let ok = tokio::runtime::Builder::new_multi_thread().enable_all().build().expect("tokio").block_on(update_probe(default_config()));
        let _ = std::fs::remove_dir_all(&dir);
        std::process::exit(if ok { 0 } else { 1 });
    }
    let mut opt = |name: &str| -> Option<String> {
        let i = argv.iter().position(|a| a == name)?;
        if i + 1 < argv.len() {
            let v = argv.remove(i + 1);
            argv.remove(i);
            Some(v)
        } else {
            None
        }
    };
    let data_opt = opt("--data");
    let port = opt("--port");
    // auch ohne „--nzblnk“: ein nzblnk:-Link steht direkt als Argument da
    let nzblnk = opt("--nzblnk").or_else(|| argv.iter().find(|a| a.get(..7).is_some_and(|s| s.eq_ignore_ascii_case("nzblnk:"))).cloned());
    if let Some(d) = &data_opt {
        let abs = std::path::absolute(d).unwrap_or_else(|_| PathBuf::from(d));
        // SAFETY: vor dem Start weiterer Threads
        unsafe { std::env::set_var("NEOBINZ_HOME", abs) };
    }
    let no_window = has(&argv, "--no-window") || has(&argv, "--headless");
    let rt = tokio::runtime::Builder::new_multi_thread().enable_all().build().expect("tokio");
    rt.block_on(async_main(argv, started_with, data_opt, port, nzblnk, no_window));
}

async fn async_main(argv: Vec<String>, started_with: Vec<String>, data_opt: Option<String>, port: Option<String>, nzblnk: Option<String>, no_window: bool) {
    let has = |f: &str| argv.iter().any(|x| x == f);
    if has("--mcp") {
        // KI-Schnittstelle: spricht mit der laufenden Instanz, startet sie bei Bedarf ohne Fenster.
        // config.json nicht selbst anlegen – sonst entfiele beim ersten echten Start der Alt.Binz-Import.
        let mut c = if config_exists() { load_config() } else { default_config() };
        if let Some(p) = port_opt(&port) {
            c.ui.port = p;
        }
        let mut extra = vec!["--no-window".to_string()];
        if let Some(d) = &data_opt {
            extra.push("--data".into());
            extra.push(std::path::absolute(d).unwrap_or_else(|_| d.into()).to_string_lossy().into_owned());
        }
        if let Some(p) = &port {
            extra.push("--port".into());
            extra.push(p.clone());
        }
        let exe = exe_path();
        let start: Arc<dyn Fn() + Send + Sync> = Arc::new(move || {
            let _ = platform::spawn_detached(&exe, &extra);
        });
        mcp::run_mcp_server(base_url(&c), VERSION, start).await;
        return;
    }

    let files: Vec<PathBuf> = argv
        .iter()
        .filter(|a| !a.starts_with("--"))
        .map(|a| std::path::absolute(a).unwrap_or_else(|_| PathBuf::from(a)))
        .filter(|p| p.extension().is_some_and(|e| e.eq_ignore_ascii_case("nzb")) && p.is_file())
        .collect();

    let first_run = !config_exists();
    let mut cfg = load_config();
    let mut import_summary: Vec<String> = vec![];
    if first_run && cfg!(windows) {
        // Erster Start: vorhandene Alt.Binz-Einstellungen übernehmen (ohne Passwörter)
        let r = compat::import_altbinz(&cfg).await;
        if r.found {
            cfg = r.config;
            import_summary = r.summary;
            let _ = save_config(&cfg);
        }
    }
    if let Some(p) = port_opt(&port) {
        cfg.ui.port = p;
    }

    if let Some(Err(e)) = nzblnk.as_deref().map(nb_nzblnk::parse_link) {
        link_failed(&e.to_string(), no_window);
        std::process::exit(1);
    }
    if has("--register") {
        match compat::register_nzb_handler(&exe_path()).await {
            Ok(m) => println!("{m}"),
            Err(e) => {
                eprintln!("{e}");
                std::process::exit(1);
            }
        }
        return;
    }

    // Einzelinstanz: läuft schon eine? Dann nur Dateien übergeben / Fenster zeigen.
    if ping(&cfg).await {
        hand_over(&cfg, &files, nzblnk.as_deref(), no_window).await;
        return;
    }
    // vorgemerktes Update einspielen bzw. eine nicht startende neue Version zurücknehmen
    let updater = match tokio::task::block_in_place(|| updater::begin(&exe_path(), cfg.ui.auto_update, &started_with)) {
        updater::Begin::Run(u) => u,
        updater::Begin::Exit => return,
    };
    #[cfg(feature = "update-test")]
    assert!(option_env!("NEOBINZ_TEST_CRASH") != Some("start"), "Testbau: startet nicht");
    // Sperrdatei: verhindert, dass zwei Instanzen gleichzeitig dieselbe Warteschlange laden
    let _lock = match lock::acquire(|| ping(&cfg)).await {
        Some(l) => l,
        None => {
            hand_over(&cfg, &files, nzblnk.as_deref(), no_window).await;
            return;
        }
    };

    let addr = format!("{}:{}", cfg.ui.host, cfg.ui.port);
    let listener = match tokio::net::TcpListener::bind(&addr).await {
        Ok(l) => l,
        Err(e) => {
            if e.kind() == std::io::ErrorKind::AddrInUse && ping(&cfg).await {
                // Zwei Starts gleichzeitig: die andere Instanz hat gewonnen
                hand_over(&cfg, &files, nzblnk.as_deref(), no_window).await;
                return;
            }
            let msg = if e.kind() == std::io::ErrorKind::AddrInUse {
                format!(
                    "Port {} ist belegt (läuft ein anderes Programm darauf?). Bitte in {} unter \"ui\" einen anderen \"port\" eintragen.",
                    cfg.ui.port,
                    config_path().display()
                )
            } else {
                format!("HTTP-Server konnte nicht starten: {e}")
            };
            drop(_lock); // process::exit überspringt Drop
            updater.excuse();
            fatal(&msg, !no_window);
        }
    };

    let engine = Engine::new(cfg.clone(), app_dir());
    spawn_log_file(&engine);
    if let Err(e) = engine.start().await {
        drop(_lock);
        updater.excuse();
        fatal(&format!("NeoBinz konnte nicht starten: {e}"), !no_window);
    }
    for l in &import_summary {
        engine.log("info", format!("Alt.Binz-Import: {l}"));
    }
    let ctx = server::Ctx::new(engine.clone(), exe_path(), updater.clone());
    server::spawn_event_bridge(ctx.clone());
    let weak = Arc::downgrade(&ctx);
    updater.on_change(move || {
        if let Some(c) = weak.upgrade() {
            c.broadcast("update", &c.updater.view());
        }
    });
    let e = engine.clone();
    updater.spawn_confirm(move |level, msg| e.log(level, msg));
    let (a, b) = (engine.clone(), engine.clone());
    updater.spawn_daily(move || a.config().ui.auto_update, move |level, msg| b.log(level, msg));
    let app = server::router(ctx.clone());

    let url = base_url(&cfg);
    println!("NeoBinz {VERSION} läuft: {url}");
    for f in &files {
        match std::fs::read(f) {
            Ok(b) => {
                let name = f.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
                if let Err(e) = engine.add_nzb(&String::from_utf8_lossy(&b), &name, None, None, None, false).await {
                    eprintln!("{}: {e}", f.display());
                }
            }
            Err(e) => eprintln!("{}: {e}", f.display()),
        }
    }
    if let Some(l) = &nzblnk
        && let Err(e) = nzblnk::start(&ctx, l)
    {
        engine.log("error", format!("NZB-Link: {}", e.msg));
        // nicht hier warten: das Meldungsfenster hält den Aufrufer an, bis es geschlossen wird
        std::thread::spawn(move || link_failed(&e.msg, no_window));
    }
    if !no_window && cfg.ui.open_window {
        platform::open_window(&url, &data_dir().join("fenster"), &cfg.ui.theme);
    }

    let stop = ctx.clone();
    let shutdown = async move {
        tokio::select! {
            _ = stop.shutdown.notified() => {}
            _ = tokio::signal::ctrl_c() => {}
            _ = term_signal() => {}
        }
    };
    // Offene Live-Verbindungen (SSE) der Fenster würden das sanfte Beenden endlos aufhalten:
    // nach dem Signal höchstens 3 s auf laufende Anfragen warten.
    let (stop_tx, stop_rx) = tokio::sync::oneshot::channel::<()>();
    let serve = tokio::spawn(async move {
        let _ = axum::serve(listener, app).with_graceful_shutdown(async move { let _ = stop_rx.await; }).await;
    });
    shutdown.await;
    let _ = stop_tx.send(());
    let _ = tokio::time::timeout(Duration::from_secs(3), serve).await;
    println!("NeoBinz wird beendet …");
    let _ = tokio::time::timeout(Duration::from_secs(10), engine.stop()).await;
    drop(_lock);
    updater.confirm();
    // Update einspielen, falls beim Beenden vorgemerkt; ein offenes Fenster verbindet sich danach von selbst neu
    let mut again = vec!["--no-window".to_string()];
    for (name, value) in [("--data", &data_opt), ("--port", &port)] {
        if let Some(v) = value {
            again.extend([name.to_string(), v.clone()]);
        }
    }
    tokio::task::block_in_place(|| updater.finish(&again));
    std::process::exit(0);
}

#[cfg(unix)]
async fn term_signal() {
    if let Ok(mut s) = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate()) {
        s.recv().await;
    } else {
        std::future::pending::<()>().await
    }
}
#[cfg(not(unix))]
async fn term_signal() {
    std::future::pending::<()>().await
}
