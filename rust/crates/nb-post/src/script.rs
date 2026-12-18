//! Benutzerskript nach der Nachbearbeitung (ohne Shell).
use std::path::PathBuf;
use std::sync::LazyLock;

use regex::Regex;

use crate::cancel::CancelFlag;
use crate::tool::{LogFn, RunOpts, run_tool};

/// Quote-bewusste Zerlegung einer Befehlszeile (ohne Shell). Unterstützt "…", '…' und \" .
pub fn split_command_line(line: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut cur = String::new();
    let mut has = false;
    let mut q: Option<char> = None;
    let chars: Vec<char> = line.chars().collect();
    let mut i = 0;
    while i < chars.len() {
        let c = chars[i];
        if let Some(qc) = q {
            if c == qc {
                q = None;
            } else if c == '\\' && qc == '"' && chars.get(i + 1) == Some(&'"') {
                cur.push('"');
                i += 1;
            } else {
                cur.push(c);
            }
        } else if c == '"' || c == '\'' {
            q = Some(c);
            has = true;
        } else if c.is_whitespace() {
            if has || !cur.is_empty() {
                out.push(std::mem::take(&mut cur));
                has = false;
            }
        } else {
            cur.push(c);
        }
        i += 1;
    }
    if has || !cur.is_empty() {
        out.push(cur);
    }
    out
}

/// Platzhalter für das Skript.
pub(crate) struct ScriptVars {
    pub dir: String,
    pub name: String,
    pub status: String,
}

static RE_VAR: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\{(dir|name|status)\}").unwrap());
static RE_SHELL_CHARS: LazyLock<Regex> = LazyLock::new(|| Regex::new(r#"[&|<>^%"!]"#).unwrap());

fn sub(s: &str, vars: &ScriptVars, clean: bool) -> String {
    RE_VAR
        .replace_all(s, |c: &regex::Captures| {
            let v = match &c[1] {
                "dir" => &vars.dir,
                "name" => &vars.name,
                _ => &vars.status,
            };
            if clean { RE_SHELL_CHARS.replace_all(v, "_").into_owned() } else { v.clone() }
        })
        .into_owned()
}

/// Führt das Skript aus; liefert (ok, Hinweis für die Meldung).
pub(crate) async fn run_script(script: &str, vars: &ScriptVars, log: &LogFn, cancel: &CancelFlag) -> (bool, String) {
    let parts = split_command_line(script.trim());
    let Some(first) = parts.first() else { return (true, String::new()) };
    let rest = &parts[1..];
    let is_batch = cfg!(windows) && {
        let l = first.to_lowercase();
        l.ends_with(".cmd") || l.ends_with(".bat")
    };
    let (cmd, args): (String, Vec<String>) = if is_batch {
        // .cmd/.bat brauchen cmd.exe; Werte werden dafür von Shell-Sonderzeichen befreit
        let mut a: Vec<String> = vec!["/d".into(), "/c".into(), "call".into(), first.clone()];
        a.extend(rest.iter().map(|x| sub(x, vars, true)));
        let comspec = std::env::var("ComSpec").ok().filter(|s| !s.is_empty()).unwrap_or_else(|| "cmd.exe".into());
        (comspec, a)
    } else {
        (sub(first, vars, false), rest.iter().map(|x| sub(x, vars, false)).collect())
    };
    let opts = RunOpts {
        cwd: Some(PathBuf::from(&vars.dir)),
        label: Some("Skript".into()),
        log: Some(log.clone()),
        cancel: Some(cancel.clone()),
        ..Default::default()
    };
    let r = run_tool(&cmd, &args, opts).await;
    if let Some(e) = r.error {
        return (false, format!("Skript nicht startbar: {e}"));
    }
    if r.code != Some(0) {
        let code = r.code.map_or_else(|| "null".to_string(), |c| c.to_string());
        return (false, format!("Skript endete mit Code {code}"));
    }
    (true, String::new())
}
