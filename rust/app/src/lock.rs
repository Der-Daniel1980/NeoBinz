//! Sperrdatei für die Einzelinstanz: verhindert, dass zwei Instanzen gleichzeitig dieselbe
//! Warteschlange laden. Gültig = Prozess lebt UND die Datei wurde kürzlich erneuert (Herzschlag 30 s).
use crate::platform::pid_alive;
use nb_core::config::data_dir;
use std::future::Future;
use std::path::PathBuf;
use std::time::{Duration, SystemTime};

const LOCK_FRESH: Duration = Duration::from_secs(90);

fn lock_path() -> PathBuf {
    data_dir().join("neobinz.lock")
}

struct Holder {
    pid: u32,
    valid: bool,
}

fn holder() -> Option<Holder> {
    let p = lock_path();
    let txt = std::fs::read_to_string(&p).ok()?;
    let m = std::fs::metadata(&p).ok()?;
    let pid: u32 = txt.trim().parse().unwrap_or(0);
    let fresh = m.modified().ok().and_then(|t| SystemTime::now().duration_since(t).ok()).is_some_and(|d| d < LOCK_FRESH);
    Some(Holder { pid, valid: pid_alive(pid) && fresh })
}

enum Create {
    Ok,
    Exists,
    Unsupported,
}

/// Sperre atomar anlegen: PID erst in eine eigene Datei schreiben, dann per Hardlink einhängen.
fn create() -> Create {
    let lp = lock_path();
    let tmp = PathBuf::from(format!("{}.{}.tmp", lp.display(), std::process::id()));
    let res = (|| {
        if std::fs::write(&tmp, std::process::id().to_string()).is_err() {
            return Create::Unsupported;
        }
        match std::fs::hard_link(&tmp, &lp) {
            Ok(()) => Create::Ok,
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => Create::Exists,
            Err(_) => {
                // Dateisystem ohne Hardlinks: exklusiv anlegen
                match std::fs::OpenOptions::new().write(true).create_new(true).open(&lp) {
                    Ok(mut f) => {
                        use std::io::Write;
                        let _ = f.write_all(std::process::id().to_string().as_bytes());
                        Create::Ok
                    }
                    Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => Create::Exists,
                    Err(_) => Create::Unsupported,
                }
            }
        }
    })();
    let _ = std::fs::remove_file(&tmp);
    res
}

/// Hält die Sperre; beim Freigeben wird die Datei entfernt (nur wenn sie noch uns gehört).
pub struct LockGuard {
    owned: bool,
    beat: Option<tokio::task::JoinHandle<()>>,
}

impl Drop for LockGuard {
    fn drop(&mut self) {
        if let Some(b) = self.beat.take() {
            b.abort();
        }
        if self.owned {
            let p = lock_path();
            if std::fs::read_to_string(&p).map(|t| t.trim() == std::process::id().to_string()).unwrap_or(false) {
                let _ = std::fs::remove_file(p);
            }
        }
    }
}

fn guard() -> LockGuard {
    let beat = tokio::spawn(async {
        let mut t = tokio::time::interval(Duration::from_secs(30));
        loop {
            t.tick().await;
            if let Ok(f) = std::fs::OpenOptions::new().write(true).open(lock_path()) {
                let _ = f.set_modified(SystemTime::now());
            }
        }
    });
    LockGuard { owned: true, beat: Some(beat) }
}

/// Some = diese Instanz darf laufen; None = eine andere läuft (bzw. startet gerade).
pub async fn acquire<F, Fut>(ping: F) -> Option<LockGuard>
where
    F: Fn() -> Fut,
    Fut: Future<Output = bool>,
{
    let _ = std::fs::create_dir_all(data_dir());
    for _ in 0..5 {
        match create() {
            Create::Unsupported => return Some(LockGuard { owned: false, beat: None }), // nicht am Start hindern
            Create::Ok => return Some(guard()),
            Create::Exists => {}
        }
        let Some(h) = holder() else { continue }; // gerade verschwunden – neu versuchen
        if h.valid {
            // andere Instanz läuft oder startet gerade: bis zu 60 s auf ihre Antwort warten
            for _ in 0..120 {
                if ping().await {
                    return None;
                }
                tokio::time::sleep(Duration::from_millis(500)).await;
                if !holder().is_some_and(|x| x.valid) {
                    break;
                }
            }
            if ping().await {
                return None;
            }
            if holder().is_some_and(|x| x.valid) {
                return None; // startet noch – nicht doppelt starten
            }
        }
        // verwaiste Sperre (Absturz): nur entfernen, wenn sie noch dieselbe ist
        if let Some(again) = holder()
            && !again.valid && again.pid == h.pid {
                let _ = std::fs::remove_file(lock_path());
            }
        tokio::time::sleep(Duration::from_millis(50 + (std::process::id() as u64 % 200))).await;
    }
    if ping().await { None } else { Some(LockGuard { owned: false, beat: None }) }
}
