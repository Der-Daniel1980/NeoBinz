//! Externe Werkzeuge starten (ohne Shell, ohne Konsolenfenster), Ausgabe streamen und protokollieren.
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{Arc, LazyLock};

use regex::Regex;
use tokio::io::AsyncReadExt;

use crate::cancel::CancelFlag;

/// Protokoll-Callback (eine Zeile je Aufruf).
pub type LogFn = Arc<dyn Fn(&str) + Send + Sync>;

/// Empfänger der rohen Werkzeugausgabe (dekodierte Blöcke).
pub type OutputFn = Box<dyn FnMut(&str) + Send>;

/// Ergebnis eines Werkzeuglaufs. `code` ist None bei Startfehler oder Abbruch durch Signal.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct RunResult {
    pub code: Option<i32>,
    pub output: String,
    pub error: Option<String>,
}

/// Programm und Argumente, wie sie gestartet werden.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ToolCommand {
    pub cmd: String,
    pub args: Vec<String>,
}

/// Optionen für [`run_tool`].
#[derive(Default)]
pub struct RunOpts {
    pub cwd: Option<PathBuf>,
    /// Präfix im Protokoll; Standard: Dateiname des Werkzeugs
    pub label: Option<String>,
    pub log: Option<LogFn>,
    /// Standard 400
    pub max_log_lines: Option<usize>,
    /// bekommt jeden dekodierten Ausgabeblock (stdout und stderr)
    pub on_output: Option<OutputFn>,
    /// beendet den Prozess, sobald ausgelöst
    pub cancel: Option<CancelFlag>,
}

static RE_SCRIPT: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)\.(m?js|cjs|ts)$").unwrap());

/// Fortschritts- und Routinezeilen von par2/7z/unrar, die nicht ins Protokoll gehören.
static NOISE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r#"^\s*([0-9]{1,3}%(\s.*)?|(Loading|Scanning|Repairing|Opening|Verifying source files|Verifying repaired files|Scanning extra files)\b.*|Target: ".*" - found\.)\s*$"#,
    )
    .unwrap()
});

/// Baut Kommando + Argumente. Pfade auf Skripte (.js/.mjs/.cjs/.ts) werden mit `node` (aus PATH) ausgeführt.
pub fn build_command(tool: &str, args: &[String]) -> ToolCommand {
    if RE_SCRIPT.is_match(tool) {
        let mut a = vec![tool.to_string()];
        a.extend(args.iter().cloned());
        return ToolCommand { cmd: "node".into(), args: a };
    }
    ToolCommand { cmd: tool.to_string(), args: args.to_vec() }
}

fn basename(p: &str) -> String {
    Path::new(p).file_name().map(|s| s.to_string_lossy().into_owned()).unwrap_or_else(|| p.to_string())
}

/// Dekodiert UTF-8 blockweise; unvollständige Zeichen am Blockende warten auf den nächsten Block.
#[derive(Default)]
struct Utf8Stream {
    buf: Vec<u8>,
}

impl Utf8Stream {
    fn push(&mut self, data: &[u8]) -> String {
        self.buf.extend_from_slice(data);
        let mut out = String::new();
        loop {
            match std::str::from_utf8(&self.buf) {
                Ok(s) => {
                    out.push_str(s);
                    self.buf.clear();
                    return out;
                }
                Err(e) => {
                    let valid = e.valid_up_to();
                    out.push_str(&String::from_utf8_lossy(&self.buf[..valid]));
                    match e.error_len() {
                        None => {
                            self.buf.drain(..valid);
                            return out;
                        }
                        Some(n) => {
                            out.push('\u{FFFD}');
                            self.buf.drain(..valid + n);
                        }
                    }
                }
            }
        }
    }

    fn finish(&mut self) -> String {
        let s = String::from_utf8_lossy(&self.buf).into_owned();
        self.buf.clear();
        s
    }
}

/// Zerlegt an `\n`, an `\r` ohne folgendes `\n` und an Rückschritt-Folgen (7z -bsp1); Rest bleibt offen.
fn split_parts(s: &str) -> (Vec<String>, String) {
    let mut parts = Vec::new();
    let mut cur = String::new();
    let mut it = s.chars().peekable();
    while let Some(c) = it.next() {
        match c {
            '\n' => parts.push(std::mem::take(&mut cur)),
            '\r' => {
                if it.peek() == Some(&'\n') {
                    cur.push('\r');
                } else {
                    parts.push(std::mem::take(&mut cur));
                }
            }
            '\u{8}' => {
                while it.peek() == Some(&'\u{8}') {
                    it.next();
                }
                parts.push(std::mem::take(&mut cur));
            }
            c => cur.push(c),
        }
    }
    (parts, cur)
}

struct OutState {
    output: String,
    logged: usize,
    pending: [String; 2],
    dec: [Utf8Stream; 2],
    max_lines: usize,
    label: String,
    log: Option<LogFn>,
    on_output: Option<OutputFn>,
}

impl OutState {
    fn emit(&mut self, line: &str) {
        let line: String = line.chars().filter(|&c| c != '\r' && c != '\u{8}').collect();
        let line = line.trim_end();
        if line.trim().is_empty() || NOISE.is_match(line) {
            return;
        }
        if self.logged < self.max_lines
            && let Some(log) = &self.log
        {
            let shown = if line.chars().count() > 300 {
                format!("{}…", line.chars().take(300).collect::<String>())
            } else {
                line.to_string()
            };
            log(&format!("[{}] {shown}", self.label));
        }
        self.logged += 1;
    }

    fn feed_text(&mut self, key: usize, chunk: &str) {
        if chunk.is_empty() {
            return;
        }
        self.output.push_str(chunk);
        if let Some(cb) = self.on_output.as_mut() {
            cb(chunk);
        }
        self.pending[key].push_str(chunk);
        let (parts, rest) = split_parts(&self.pending[key]);
        self.pending[key] = rest;
        for p in parts {
            self.emit(&p);
        }
    }

    fn feed(&mut self, key: usize, data: &[u8]) {
        let text = self.dec[key].push(data);
        self.feed_text(key, &text);
    }

    fn close(&mut self) {
        for key in 0..2 {
            let text = self.dec[key].finish();
            self.feed_text(key, &text);
        }
        let a = std::mem::take(&mut self.pending[0]);
        let b = std::mem::take(&mut self.pending[1]);
        self.emit(&a);
        self.emit(&b);
        if self.logged > self.max_lines
            && let Some(log) = &self.log
        {
            log(&format!("[{}] … {} weitere Zeilen unterdrückt", self.label, self.logged - self.max_lines));
        }
    }
}

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

/// Startet ein Werkzeug ohne Shell und ohne Konsolenfenster, sammelt die Ausgabe und protokolliert sie
/// zeilenweise (Fortschrittszeilen werden ausgefiltert). Bei Abbruch wird der Prozess beendet.
pub async fn run_tool(tool: &str, args: &[String], opts: RunOpts) -> RunResult {
    let ToolCommand { cmd, args: a } = build_command(tool, args);
    let cancel = opts.cancel.clone().unwrap_or_default();
    let mut st = OutState {
        output: String::new(),
        logged: 0,
        pending: [String::new(), String::new()],
        dec: [Utf8Stream::default(), Utf8Stream::default()],
        max_lines: opts.max_log_lines.unwrap_or(400),
        label: opts.label.clone().unwrap_or_else(|| basename(tool)),
        log: opts.log.clone(),
        on_output: opts.on_output,
    };
    if cancel.is_cancelled() {
        return RunResult { code: None, output: String::new(), error: Some("abgebrochen".into()) };
    }
    let mut c = tokio::process::Command::new(&cmd);
    c.args(&a).stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped()).kill_on_drop(true);
    if let Some(d) = &opts.cwd {
        c.current_dir(d);
    }
    #[cfg(windows)]
    c.creation_flags(CREATE_NO_WINDOW);
    let mut child = match c.spawn() {
        Ok(ch) => ch,
        Err(e) => return RunResult { code: None, output: String::new(), error: Some(e.to_string()) },
    };
    let mut out = child.stdout.take();
    let mut err = child.stderr.take();
    let mut ob = vec![0u8; 16 * 1024];
    let mut eb = vec![0u8; 16 * 1024];
    let mut cancelled = false;
    while out.is_some() || err.is_some() {
        tokio::select! {
            r = async { match out.as_mut() { Some(s) => s.read(&mut ob).await, None => Ok(0) } }, if out.is_some() => {
                match r {
                    Ok(n) if n > 0 => st.feed(0, &ob[..n]),
                    _ => out = None,
                }
            }
            r = async { match err.as_mut() { Some(s) => s.read(&mut eb).await, None => Ok(0) } }, if err.is_some() => {
                match r {
                    Ok(n) if n > 0 => st.feed(1, &eb[..n]),
                    _ => err = None,
                }
            }
            _ = cancel.cancelled() => {
                cancelled = true;
                let _ = child.start_kill();
                break;
            }
        }
    }
    drop(out);
    drop(err);
    let status = child.wait().await;
    st.close();
    if cancelled {
        return RunResult { code: status.ok().and_then(|s| s.code()), output: st.output, error: Some("abgebrochen".into()) };
    }
    match status {
        Ok(s) => RunResult { code: s.code(), output: st.output, error: None },
        Err(e) => RunResult { code: None, output: st.output, error: Some(e.to_string()) },
    }
}

static RE_TOTAL: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"There are ([0-9]+) recoverable files").unwrap());
static RE_TARGET: LazyLock<Regex> = LazyLock::new(|| Regex::new(r#"Target: "[^"]*" - "#).unwrap());
static RE_PROG: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(Loading|Scanning|Repairing)[^\r\n%]*?([0-9]{1,3}(?:\.[0-9]+)?)%").unwrap());
static RE_PCT: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"([0-9]{1,3})%").unwrap());

/// Wandelt die Ausgabe von par2 in einen Gesamtfortschritt um (Dateien × Prozent der aktuellen Datei).
/// Der Callback bekommt (Prozent oder None, Anzeigetext).
pub fn par2_progress_parser<F>(mut cb: F) -> impl FnMut(&str) + Send
where
    F: FnMut(Option<f64>, &str) + Send,
{
    let (mut total, mut targets, mut best, mut rest) = (0u64, 0u64, 0f64, String::new());
    // par2 schreibt gepuffert in die Pipe: Zeilen können über Blöcke verteilt sein → nur ganze Zeilen auswerten
    move |data: &str| {
        let buf = format!("{rest}{data}");
        let Some(cut) = buf.rfind(['\n', '\r']) else {
            let mut start = buf.len().saturating_sub(4096);
            while !buf.is_char_boundary(start) {
                start += 1;
            }
            rest = buf[start..].to_string();
            return;
        };
        rest = buf[cut + 1..].to_string();
        let chunk = &buf[..cut + 1];
        if let Some(m) = RE_TOTAL.captures(chunk) {
            total = m[1].parse().unwrap_or(0);
        }
        if chunk.contains("Verifying repaired files") {
            targets = 0;
            best = 0.0;
        }
        targets += RE_TARGET.find_iter(chunk).count() as u64;
        let last = RE_PROG.captures_iter(chunk).last();
        let last = last.as_ref().map(|c| (c.get(1).map_or("", |g| g.as_str()), c[2].parse::<f64>().unwrap_or(0.0)));
        if let Some(("Repairing", v)) = last {
            best = 0.0;
            cb(Some(v.min(100.0)), "Repariere");
            return;
        }
        let scanning = matches!(last, Some(("Scanning", _)));
        if total > 0 && (targets > 0 || scanning) {
            let cur = match last {
                Some(("Scanning", v)) => v / 100.0,
                _ => 0.0,
            };
            // nur vorwärts (mehrere Dateien werden parallel geprüft)
            let t = total as f64;
            best = best.max((((targets as f64 + cur).min(t)) / t * 100.0).min(100.0));
            cb(Some(best), &format!("Prüfe Datei {} von {total}", (targets + 1).min(total)));
        } else if let Some(("Loading", _)) = last {
            cb(None, "Lade Reparaturdaten"); // mehrere par2-Dateien je 0–100 % → ohne Prozentangabe
        }
    }
}

/// Letzte Prozentangabe in der Ausgabe von 7z (-bsp1) bzw. unrar.
pub fn percent_in(chunk: &str) -> Option<f64> {
    let last = RE_PCT.captures_iter(chunk).last()?;
    let v: f64 = last[1].parse().ok()?;
    (0.0..=100.0).contains(&v).then_some(v)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn split_wie_ts() {
        let (p, r) = split_parts("a\nb\r\nc\rd\u{8}\u{8}e\u{8}f");
        assert_eq!(p, vec!["a", "b\r", "c", "d", "e"]);
        assert_eq!(r, "f");
        let (p, r) = split_parts("x\r");
        assert_eq!(p, vec!["x"]);
        assert_eq!(r, "");
    }

    #[test]
    fn utf8_ueber_blockgrenzen() {
        let mut d = Utf8Stream::default();
        let bytes = "Prüfe".as_bytes();
        assert_eq!(d.push(&bytes[..3]), "Pr");
        assert_eq!(d.push(&bytes[3..]), "üfe");
        assert_eq!(d.push(&[0xff, b'a']), "\u{FFFD}a");
        assert_eq!(d.push(&[0xc3]), "");
        assert_eq!(d.finish(), "\u{FFFD}");
    }

    #[test]
    fn noise_filter() {
        assert!(NOISE.is_match("  42% 3 - film.mkv"));
        assert!(NOISE.is_match("Scanning: \"a.rar\": 50.0%"));
        assert!(NOISE.is_match("Target: \"a.rar\" - found."));
        assert!(!NOISE.is_match("Target: \"a.rar\" - damaged. Found 3 of 4 data blocks."));
        assert!(!NOISE.is_match("Everything is Ok"));
    }
}
