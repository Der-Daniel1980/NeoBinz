//! par2: Fähigkeiten erkennen, Argumente bauen (Multicore), Ergebnis deuten.
use std::collections::HashMap;
use std::sync::{Arc, LazyLock, Mutex};

use regex::Regex;
use serde::{Deserialize, Serialize};
use tokio::sync::OnceCell;

use crate::tool::{RunOpts, run_tool};

/// Was das par2-Binary versteht.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Par2Caps {
    /// -t<n>: Threads
    pub threads: bool,
    /// -T<n>: Dateien parallel
    pub file_threads: bool,
    /// -m<n>: Speicher in MB
    pub memory: bool,
    pub version: String,
}

type CapsCell = Arc<OnceCell<Arc<Par2Caps>>>;
static CAPS_CACHE: LazyLock<Mutex<HashMap<String, CapsCell>>> = LazyLock::new(|| Mutex::new(HashMap::new()));

/// Erkennt (einmalig je Binärdatei), ob par2 -t / -T / -m versteht. Gleiche Binärdatei → dasselbe `Arc`.
pub async fn detect_par2_caps(par2: &str) -> Arc<Par2Caps> {
    let cell = {
        let mut m = CAPS_CACHE.lock().unwrap_or_else(|e| e.into_inner());
        m.entry(par2.to_string()).or_default().clone()
    };
    cell.get_or_init(|| async {
        let v = run_tool(par2, &["-V".to_string()], RunOpts::default()).await;
        let h = run_tool(par2, &["-h".to_string()], RunOpts::default()).await;
        Arc::new(parse_caps(&format!("{}\n", v.output), &format!("{}\n", h.output)))
    })
    .await
    .clone()
}

/// Leert den Cache von [`detect_par2_caps`].
pub fn clear_par2_caps_cache() {
    CAPS_CACHE.lock().unwrap_or_else(|e| e.into_inner()).clear();
}

static RE_TURBO: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)turbo").unwrap());
static RE_VERSION: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)version\s+([0-9]+)\.([0-9]+)").unwrap());

/// Reine Auswertung der Ausgaben von `par2 -V` und `par2 -h`.
pub fn parse_caps(version_out: &str, help_out: &str) -> Par2Caps {
    let turbo = RE_TURBO.is_match(version_out) || RE_TURBO.is_match(help_out);
    let (major, minor) = RE_VERSION
        .captures(version_out)
        .map(|m| (m[1].parse::<u64>().unwrap_or(0), m[2].parse::<u64>().unwrap_or(0)))
        .unwrap_or((0, 0));
    let recent = major > 0 || minor >= 8;
    Par2Caps {
        threads: help_out.contains("-t<n>") || turbo || recent,
        file_threads: help_out.contains("-T<n>") || (turbo && major >= 1),
        memory: help_out.contains("-m<n>") || turbo,
        version: version_out.lines().find(|l| !l.trim().is_empty()).unwrap_or("").trim().to_string(),
    }
}

/// Prüfen (`v`) oder Reparieren (`r`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Par2Mode {
    Verify,
    Repair,
}

/// Umgebung für [`build_par2_args`]; None = vom System abfragen.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct Par2Env {
    pub cores: Option<usize>,
    pub free_mem: Option<u64>,
}

/// Baut die par2-Argumente mit -t (Kerne), -T (min(Kerne, 8)) und -m (¼ des freien Speichers, max. 4096 MB).
pub fn build_par2_args(caps: &Par2Caps, mode: Par2Mode, file: &str, env: Par2Env) -> Vec<String> {
    let cores = env.cores.unwrap_or_else(crate::sys::available_parallelism).max(1);
    let mut args = vec![match mode {
        Par2Mode::Verify => "v",
        Par2Mode::Repair => "r",
    }
    .to_string()]; // ohne -q: par2 meldet Fortschritt in %
    if caps.threads {
        args.push(format!("-t{cores}"));
    }
    if caps.file_threads {
        args.push(format!("-T{}", cores.min(8)));
    }
    if caps.memory {
        let free = env.free_mem.unwrap_or_else(crate::sys::free_memory);
        let mb = (free / 4 / (1024 * 1024)).min(4096);
        if mb >= 64 {
            args.push(format!("-m{mb}"));
        }
    }
    args.push("--".into());
    args.push(file.into());
    args
}

/// Gedeutetes par2-Ergebnis.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Par2State {
    Ok,
    Repairable,
    Impossible,
    Unknown,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Par2Outcome {
    pub code: Option<i32>,
    pub state: Par2State,
    pub text: String,
}

static RE_IMPOSSIBLE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)repair is not possible").unwrap());
static RE_REQUIRED: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)repair is required").unwrap());

/// Deutet Exit-Code und Ausgabe von par2.
pub fn interpret_par2(code: Option<i32>, output: &str) -> Par2Outcome {
    let state = if code == Some(0) {
        Par2State::Ok
    } else if RE_IMPOSSIBLE.is_match(output) || code == Some(2) {
        Par2State::Impossible
    } else if RE_REQUIRED.is_match(output) || code == Some(1) {
        Par2State::Repairable
    } else {
        Par2State::Unknown
    };
    Par2Outcome { code, state, text: output.to_string() }
}
