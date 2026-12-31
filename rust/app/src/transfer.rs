//! Einstellungen exportieren und importieren – als Datei, wahlweise verschlüsselt.
//! Dateiformat Version 1 (auch die frühere Node-Ausgabe schrieb es):
//!   { format: "neobinz-settings", version: 1, app, exportedAt, encrypted: false, content }
//!   { format: "neobinz-settings", version: 1, app, exportedAt, encrypted: true,
//!     kdf: { name: "pbkdf2-sha256", iterations, salt }, cipher: "aes-256-gcm", nonce, data }
//! `content` = { sections, secrets, settings }; verschlüsselt steckt es als JSON in `data`
//! (Base64 von Chiffrat + 16-Byte-Tag, zusätzlich authentifiziert mit "neobinz-settings/1").
use crate::engine::{AResult, AppError};
use crate::stats::Stats;
use base64::engine::general_purpose::STANDARD as B64;
use base64::Engine as _;
use nb_core::config::normalize_config;
use nb_core::Config;
use ring::aead::{Aad, LessSafeKey, Nonce, UnboundKey, AES_256_GCM};
use ring::rand::{SecureRandom, SystemRandom};
use serde_json::{json, Map, Value};
use std::num::NonZeroU32;
use std::path::Path;

pub const SETTINGS_FORMAT: &str = "neobinz-settings";
pub const SECTIONS: [&str; 7] = ["servers", "indexers", "folders", "post", "tools", "ui", "stats"];
pub const KDF_ITERATIONS: u32 = 600_000;
pub const MIN_PASSWORD: usize = 8;
const AAD: &[u8] = b"neobinz-settings/1";

fn check_sections(list: &Value) -> AResult<Vec<&'static str>> {
    let Some(arr) = list.as_array() else { return Err(AppError::bad("Keine Bereiche angegeben")) };
    let out = filter_sections(arr);
    if out.is_empty() {
        return Err(AppError::bad("Bitte mindestens einen Bereich auswählen"));
    }
    Ok(out)
}

fn filter_sections(arr: &[Value]) -> Vec<&'static str> {
    SECTIONS.iter().copied().filter(|s| arr.iter().any(|v| v.as_str() == Some(s))).collect()
}

fn s<'a>(v: &'a Value, k: &str) -> &'a str {
    v.get(k).and_then(Value::as_str).unwrap_or("")
}

/// Die gewählten Bereiche aus der Konfiguration (ohne Geheimnisse, wenn `secrets` aus ist).
/// `stats`: Download-Statistik für den Bereich „stats“ (siehe `crate::stats`).
pub fn pick_settings(cfg: &Config, stats: Option<&Value>, sections: &[&str], secrets: bool) -> Value {
    let c = serde_json::to_value(cfg).unwrap_or(Value::Null);
    let mut out = Map::new();
    let has = |n: &str| sections.contains(&n);
    let blank = |list: &Value, key: &str| -> Value {
        let mut l = list.clone();
        if !secrets
            && let Some(a) = l.as_array_mut() {
                for x in a {
                    x[key] = json!("");
                }
            }
        l
    };
    if has("servers") {
        out.insert("servers".into(), blank(&c["servers"], "password"));
    }
    if has("indexers") {
        out.insert("indexers".into(), blank(&c["indexers"], "apiKey"));
        out.insert("nzblnk".into(), c["nzblnk"].clone());
    }
    if has("folders") {
        for k in ["downloadDir", "completeDir", "watchDir", "minFreeSpaceMB"] {
            out.insert(k.into(), c[k].clone());
        }
    }
    if has("post") {
        out.insert("post".into(), c["post"].clone());
        out.insert("speedLimitBps".into(), c["speedLimitBps"].clone());
    }
    if has("tools") {
        out.insert("tools".into(), c["tools"].clone());
    }
    if has("stats")
        && let Some(s) = stats
    {
        out.insert("stats".into(), s.clone());
    }
    if has("ui") {
        let u = &c["ui"];
        out.insert(
            "ui".into(),
            json!({ "language": u["language"], "theme": u["theme"], "host": u["host"], "port": u["port"], "openWindow": u["openWindow"], "autoUpdate": u["autoUpdate"],
                    "apiKey": if secrets { u["apiKey"].clone() } else { json!("") } }),
        );
    }
    Value::Object(out)
}

fn derive_key(password: &str, salt: &[u8], iterations: u32) -> [u8; 32] {
    let mut key = [0u8; 32];
    let it = NonZeroU32::new(iterations).unwrap_or(NonZeroU32::MIN);
    ring::pbkdf2::derive(ring::pbkdf2::PBKDF2_HMAC_SHA256, it, salt, password.as_bytes(), &mut key);
    key
}

fn aead_key(key: &[u8; 32]) -> AResult<LessSafeKey> {
    UnboundKey::new(&AES_256_GCM, key).map(LessSafeKey::new).map_err(|_| AppError::internal("Verschlüsselung nicht verfügbar"))
}

/// Exportdatei bauen. Rechenintensiv (Schlüsselableitung) – außerhalb des async-Laufzeitsystems aufrufen.
pub fn export_settings(cfg: &Config, stats: Option<&Value>, sections: &Value, secrets: bool, password: &str, app: &str, now: &str) -> AResult<Value> {
    let sections = check_sections(sections)?;
    let content = json!({ "sections": sections, "secrets": secrets, "settings": pick_settings(cfg, stats, &sections, secrets) });
    let mut head = json!({ "format": SETTINGS_FORMAT, "version": 1, "app": app, "exportedAt": now });
    if password.is_empty() {
        head["encrypted"] = json!(false);
        head["content"] = content;
        return Ok(head);
    }
    if password.chars().count() < MIN_PASSWORD {
        return Err(AppError::bad(format!("Das Passwort muss mindestens {MIN_PASSWORD} Zeichen haben")));
    }
    let rng = SystemRandom::new();
    let mut salt = [0u8; 16];
    let mut nonce = [0u8; 12];
    rng.fill(&mut salt).and_then(|_| rng.fill(&mut nonce)).map_err(|_| AppError::internal("Zufallszahlen nicht verfügbar"))?;
    let key = aead_key(&derive_key(password, &salt, KDF_ITERATIONS))?;
    let mut buf = serde_json::to_vec(&content).map_err(|e| AppError::internal(e.to_string()))?;
    key.seal_in_place_append_tag(Nonce::assume_unique_for_key(nonce), Aad::from(AAD), &mut buf)
        .map_err(|_| AppError::internal("Verschlüsseln fehlgeschlagen"))?;
    head["encrypted"] = json!(true);
    head["kdf"] = json!({ "name": "pbkdf2-sha256", "iterations": KDF_ITERATIONS, "salt": B64.encode(salt) });
    head["cipher"] = json!("aes-256-gcm");
    head["nonce"] = json!(B64.encode(nonce));
    head["data"] = json!(B64.encode(&buf));
    Ok(head)
}

pub struct Opened {
    pub encrypted: bool,
    pub need_password: bool,
    pub app: String,
    pub exported_at: String,
    pub sections: Vec<&'static str>,
    pub secrets: bool,
    pub settings: Value,
}

fn b64(v: &Value, what: &str) -> AResult<Vec<u8>> {
    v.as_str().and_then(|s| B64.decode(s).ok()).ok_or_else(|| AppError::bad(format!("Datei beschädigt ({what})")))
}

/// Datei prüfen und (falls nötig) entschlüsseln. Ohne Passwort bei verschlüsselter Datei: need_password.
pub fn open_settings_file(file: &Value, password: &str) -> AResult<Opened> {
    if s(file, "format") != SETTINGS_FORMAT {
        return Err(AppError::bad("Das ist keine NeoBinz-Einstellungsdatei"));
    }
    if file.get("version").and_then(Value::as_i64) != Some(1) {
        return Err(AppError::bad(format!(
            "Unbekannte Version der Einstellungsdatei ({}) – bitte NeoBinz aktualisieren",
            file.get("version").map(Value::to_string).unwrap_or_default()
        )));
    }
    let app = s(file, "app").to_string();
    let exported_at = s(file, "exportedAt").to_string();
    let content: Value = match file.get("encrypted").and_then(Value::as_bool) {
        Some(true) => {
            if password.is_empty() {
                return Ok(Opened { encrypted: true, need_password: true, app, exported_at, sections: vec![], secrets: false, settings: Value::Null });
            }
            let kdf = &file["kdf"];
            let it = kdf.get("iterations").and_then(Value::as_u64).unwrap_or(0);
            if s(kdf, "name") != "pbkdf2-sha256" || s(file, "cipher") != "aes-256-gcm" || !(10_000..=10_000_000).contains(&it) {
                return Err(AppError::bad("Unbekanntes Verschlüsselungsverfahren in der Datei"));
            }
            let salt = b64(&kdf["salt"], "salt")?;
            let nonce = b64(&file["nonce"], "nonce")?;
            let mut data = b64(&file["data"], "data")?;
            let nonce: [u8; 12] = nonce.try_into().map_err(|_| AppError::bad("Datei beschädigt"))?;
            if salt.len() < 8 || data.len() < 17 {
                return Err(AppError::bad("Datei beschädigt"));
            }
            let key = aead_key(&derive_key(password, &salt, it as u32))?;
            let plain = key
                .open_in_place(Nonce::assume_unique_for_key(nonce), Aad::from(AAD), &mut data)
                .map_err(|_| AppError::bad("Falsches Passwort oder beschädigte Datei"))?;
            serde_json::from_slice(plain).map_err(|_| AppError::bad("Falsches Passwort oder beschädigte Datei"))?
        }
        Some(false) => file["content"].clone(),
        None => return Err(AppError::bad("Datei beschädigt")),
    };
    if !content["settings"].is_object() {
        return Err(AppError::bad("Datei beschädigt (Inhalt)"));
    }
    let sections = content["sections"].as_array().map(|a| filter_sections(a)).unwrap_or_default();
    Ok(Opened {
        encrypted: file["encrypted"] == json!(true),
        need_password: false,
        app,
        exported_at,
        sections,
        secrets: content["secrets"].as_bool().unwrap_or(false),
        settings: content["settings"].clone(),
    })
}

fn warnings_of(st: &Value, sections: &[&str]) -> Vec<String> {
    let mut w = vec![];
    let script = s(&st["post"], "script").trim();
    if sections.contains(&"post") && !script.is_empty() {
        w.push(format!("Enthält ein Skript nach Abschluss: {script}"));
    }
    if sections.contains(&"tools")
        && let Some(t) = st["tools"].as_object() {
            for (k, v) in t {
                if let Some(p) = v.as_str().map(str::trim).filter(|p| !p.is_empty()) {
                    w.push(format!("Enthält einen Programmpfad ({k}): {p}"));
                }
            }
        }
    let host = s(&st["ui"], "host").trim();
    if sections.contains(&"ui") && !host.is_empty() && !["127.0.0.1", "localhost", "::1"].contains(&host) {
        w.push(format!("Macht die Oberfläche im Netzwerk erreichbar (Adresse {host})"));
    }
    w
}

/// Verschlüsselte Datei in die unverschlüsselte Form bringen (rechenintensiv, für spawn_blocking).
pub fn to_plain(file: &Value, password: &str) -> AResult<Value> {
    let o = open_settings_file(file, password)?;
    if o.need_password {
        return Err(AppError::bad("Die Datei ist verschlüsselt – bitte Passwort eingeben"));
    }
    Ok(json!({ "format": SETTINGS_FORMAT, "version": 1, "app": o.app, "exportedAt": o.exported_at, "encrypted": false,
               "content": { "sections": o.sections, "secrets": o.secrets, "settings": o.settings } }))
}

pub fn preview_import(file: &Value, password: &str) -> AResult<Value> {
    let o = open_settings_file(file, password)?;
    if o.need_password {
        return Ok(json!({ "encrypted": o.encrypted, "needPassword": true, "app": o.app, "exportedAt": o.exported_at,
                          "sections": [], "secrets": false, "counts": { "servers": 0, "indexers": 0 }, "warnings": [] }));
    }
    let count = |k: &str| o.settings[k].as_array().map(Vec::len).unwrap_or(0);
    Ok(json!({
        "encrypted": o.encrypted, "needPassword": false, "app": o.app, "exportedAt": o.exported_at,
        "sections": o.sections, "secrets": o.secrets,
        "counts": { "servers": count("servers"), "indexers": count("indexers") },
        "warnings": warnings_of(&o.settings, &o.sections),
    }))
}

/// Dateisystem-Abfragen, in Tests ersetzbar.
pub struct FsCheck {
    pub is_dir: fn(&str) -> bool,
    pub is_file: fn(&str) -> bool,
}

impl Default for FsCheck {
    fn default() -> Self {
        Self { is_dir: |p| Path::new(p).is_dir(), is_file: |p| Path::new(p).is_file() }
    }
}

pub struct Applied {
    pub config: Config,
    pub notes: Vec<String>,
    pub applied: Vec<&'static str>,
    /// importierte Download-Statistik (Bereich „stats“)
    pub stats: Option<Stats>,
}

/// Gewählte Bereiche in die aktuelle Konfiguration übernehmen.
pub fn apply_import(cur: &Config, file: &Value, password: &str, wanted: &Value, fs: &FsCheck) -> AResult<Applied> {
    let o = open_settings_file(file, password)?;
    if o.need_password {
        return Err(AppError::bad("Die Datei ist verschlüsselt – bitte Passwort eingeben"));
    }
    let chosen: Vec<&'static str> = check_sections(wanted)?.into_iter().filter(|x| o.sections.contains(x)).collect();
    if chosen.is_empty() {
        return Err(AppError::bad("Die gewählten Bereiche sind in der Datei nicht enthalten"));
    }
    let st = &o.settings;
    let mut base = serde_json::to_value(cur).map_err(|e| AppError::internal(e.to_string()))?;
    let mut notes = vec![];
    let has = |n: &str| chosen.contains(&n);

    if has("servers")
        && let Some(list) = st["servers"].as_array() {
            let mut out = vec![];
            for x in list.iter().filter(|x| x.is_object()) {
                let mut x = x.clone();
                if s(&x, "password").is_empty() {
                    let m = cur.servers.iter().find(|c| c.id == s(&x, "id")).or_else(|| cur.servers.iter().find(|c| c.host == s(&x, "host") && c.username == s(&x, "username")));
                    if let Some(m) = m {
                        x["password"] = json!(m.password);
                    }
                }
                out.push(x);
            }
            let no_pw = out.iter().filter(|x| x["enabled"] != json!(false) && !s(x, "username").is_empty() && s(x, "password").is_empty()).count();
            notes.push(format!("{} Server übernommen", out.len()) + &if no_pw > 0 { format!(" – bei {no_pw} fehlt das Passwort, bitte eintragen") } else { String::new() });
            base["servers"] = Value::Array(out);
        }
    if has("indexers")
        && let Some(list) = st["indexers"].as_array() {
            let mut out = vec![];
            for x in list.iter().filter(|x| x.is_object()) {
                let mut x = x.clone();
                if s(&x, "apiKey").is_empty() {
                    let m = cur.indexers.iter().find(|c| c.id == s(&x, "id")).or_else(|| cur.indexers.iter().find(|c| c.url == s(&x, "url")));
                    if let Some(m) = m {
                        x["apiKey"] = json!(m.api_key);
                    }
                }
                out.push(x);
            }
            let no_key = out.iter().filter(|x| x["enabled"] != json!(false) && s(x, "apiKey").is_empty()).count();
            notes.push(format!("{} Indexer übernommen", out.len()) + &if no_key > 0 { format!(" – bei {no_key} fehlt der API-Schlüssel") } else { String::new() });
            base["indexers"] = Value::Array(out);
        }
    // Quellen für NZB-Links (fehlen in Dateien vor 0.8.0)
    if has("indexers") && st["nzblnk"].is_object() {
        base["nzblnk"] = st["nzblnk"].clone();
    }
    if has("folders") {
        for (k, label) in [("downloadDir", "Download-Ordner"), ("completeDir", "Fertig-Ordner"), ("watchDir", "Überwachungsordner")] {
            let Some(v) = st[k].as_str() else { continue };
            if !v.is_empty() && !(fs.is_dir)(v) {
                notes.push(format!("{label} „{v}“ gibt es hier nicht – bisheriger bleibt"));
            } else {
                base[k] = json!(v);
            }
        }
        if st["minFreeSpaceMB"].is_number() {
            base["minFreeSpaceMB"] = st["minFreeSpaceMB"].clone();
        }
        notes.push("Ordner übernommen".into());
    }
    if has("post") {
        if let (Some(src), Some(dst)) = (st["post"].as_object(), base["post"].as_object_mut()) {
            for (k, v) in src {
                dst.insert(k.clone(), v.clone());
            }
        }
        if st["speedLimitBps"].is_number() {
            base["speedLimitBps"] = st["speedLimitBps"].clone();
        }
        notes.push("Nachbearbeitung übernommen".into());
    }
    if has("tools") && st["tools"].is_object() {
        for k in ["par2", "sevenZip", "unrar"] {
            let Some(v) = st["tools"][k].as_str() else { continue };
            if !v.is_empty() && !(fs.is_file)(v) {
                base["tools"][k] = json!("");
                notes.push(format!("Programm „{v}“ gibt es hier nicht – wird automatisch gesucht"));
            } else {
                base["tools"][k] = json!(v);
            }
        }
        notes.push("Werkzeuge übernommen".into());
    }
    if has("ui") && st["ui"].is_object() {
        for k in ["language", "theme", "host", "port", "openWindow", "autoUpdate"] {
            if !st["ui"][k].is_null() {
                base["ui"][k] = st["ui"][k].clone();
            }
        }
        if !s(&st["ui"], "apiKey").is_empty() {
            base["ui"]["apiKey"] = st["ui"]["apiKey"].clone();
        }
        let port_changed = st["ui"]["port"].as_u64().is_some_and(|p| p != u64::from(cur.ui.port));
        notes.push("Oberfläche übernommen".to_string() + if port_changed { " – neuer Port gilt nach einem Neustart" } else { "" });
    }
    let mut stats = None;
    if has("stats")
        && let Some(s) = Stats::from_value(&st["stats"])
    {
        let n = s.months.len();
        notes.push(format!("Statistik übernommen ({n} {})", if n == 1 { "Monat" } else { "Monate" }));
        stats = Some(s);
    }
    Ok(Applied { config: normalize_config(&base, cur), notes, applied: chosen, stats })
}

#[cfg(test)]
mod tests {
    use super::*;
    use nb_core::config::{default_config, normalize_indexer, normalize_server};

    fn cfg() -> Config {
        let mut c = default_config();
        c.servers = vec![normalize_server(&json!({ "id": "s1", "name": "Haupt", "host": "news.example.org", "port": 563, "ssl": true,
            "username": "u1", "password": "geheim-1", "connections": 20, "priority": 0, "enabled": true }))];
        c.indexers = vec![normalize_indexer(&json!({ "id": "i1", "name": "TM", "type": "treasuremaps", "url": "https://tm.example", "apiKey": "key-123", "enabled": true }))];
        c.download_dir = r"X:\gibt\es\nicht".into();
        c.complete_dir = "/home/daniel/fertig".into();
        c.post.cleanup_all = true;
        c.ui.api_key = "sabkey0123456789abcdef".into();
        c
    }
    fn all() -> Value {
        json!(SECTIONS)
    }
    fn fake() -> FsCheck {
        FsCheck { is_dir: |p| p == "/home/daniel/fertig", is_file: |_| false }
    }

    #[test]
    fn export_without_secrets() {
        let f = export_settings(&cfg(), None, &json!(["servers", "indexers", "post"]), false, "", "0.6.0", "2026-12-19T00:00:00Z").unwrap();
        assert_eq!(f["encrypted"], json!(false));
        assert_eq!(f["content"]["sections"], json!(["servers", "indexers", "post"]));
        assert_eq!(f["content"]["settings"]["servers"][0]["password"], json!(""));
        assert_eq!(f["content"]["settings"]["indexers"][0]["apiKey"], json!(""));
        assert!(f["content"]["settings"]["downloadDir"].is_null());
        assert_eq!(f["content"]["settings"]["post"]["cleanupAll"], json!(true));
        assert!(!f.to_string().contains("geheim-1"));
    }

    #[test]
    fn encrypted_roundtrip_and_wrong_password() {
        let f = export_settings(&cfg(), None, &all(), true, "richtig-gut", "0.6.0", "t").unwrap();
        let raw = f.to_string();
        for x in ["geheim-1", "key-123", "news.example.org", "sabkey0123"] {
            assert!(!raw.contains(x), "{x}");
        }
        assert_eq!(preview_import(&f, "").unwrap()["needPassword"], json!(true));
        assert!(preview_import(&f, "falsch-falsch").unwrap_err().msg.contains("Falsches Passwort"));
        let p = preview_import(&f, "richtig-gut").unwrap();
        assert_eq!(p["sections"], all());
        assert_eq!(p["counts"], json!({ "servers": 1, "indexers": 1 }));
        let mut bad = f.clone();
        let mut d = B64.decode(f["data"].as_str().unwrap()).unwrap();
        d[3] ^= 1;
        bad["data"] = json!(B64.encode(d));
        assert!(open_settings_file(&bad, "richtig-gut").err().unwrap().msg.contains("beschädigte Datei"));
    }

    #[test]
    fn stats_are_exported_and_returned_on_import() {
        let stats = json!({ "version": 1, "since": 1000, "months": { "2026-11": { "bytes": 5000, "done": 3, "failed": 1 } } });
        let f = export_settings(&cfg(), Some(&stats), &json!(["stats", "post"]), false, "", "0.7.0", "t").unwrap();
        assert_eq!(f["content"]["sections"], json!(["post", "stats"]));
        assert_eq!(f["content"]["settings"]["stats"], stats);
        let r = apply_import(&cfg(), &f, "", &json!(["stats"]), &FsCheck::default()).unwrap();
        assert_eq!(r.applied, vec!["stats"]);
        assert_eq!(r.stats.map(|s| s.to_value()), Some(stats));
        assert!(r.notes.join(" ").contains("Statistik übernommen (1 Monat)"));
        assert!(apply_import(&cfg(), &f, "", &json!(["post"]), &FsCheck::default()).unwrap().stats.is_none());
    }

    #[test]
    fn link_sources_travel_with_the_indexers() {
        let mut src = cfg();
        src.nzblnk.nzbking = false;
        let mut f = export_settings(&src, None, &json!(["indexers"]), false, "", "0.8.0", "t").unwrap();
        let import = |f: &Value, s: &str| apply_import(&default_config(), f, "", &json!([s]), &FsCheck::default()).unwrap().config.nzblnk;
        assert_eq!(import(&f, "indexers"), src.nzblnk);
        // Dateien vor 0.8.0 kennen die Quellen nicht
        f["content"]["settings"].as_object_mut().unwrap().remove("nzblnk");
        assert_eq!(import(&f, "indexers"), default_config().nzblnk);
    }

    #[test]
    fn theme_travels_with_the_interface_settings() {
        let mut src = cfg();
        src.ui.theme = "dark".into();
        let f = export_settings(&src, None, &json!(["ui"]), false, "", "0.9.0", "t").unwrap();
        assert_eq!(apply_import(&default_config(), &f, "", &json!(["ui"]), &FsCheck::default()).unwrap().config.ui.theme, "dark");
    }

    #[test]
    fn rejects_bad_input() {
        assert_eq!(export_settings(&cfg(), None, &all(), true, "kurz", "x", "t").unwrap_err().status, 400);
        assert!(export_settings(&cfg(), None, &json!([]), true, "", "x", "t").unwrap_err().msg.contains("mindestens einen Bereich"));
        assert!(preview_import(&json!({ "format": "etwas-anderes" }), "").unwrap_err().msg.contains("keine NeoBinz-Einstellungsdatei"));
        assert!(preview_import(&json!({ "format": SETTINGS_FORMAT, "version": 2 }), "").unwrap_err().msg.contains("Unbekannte Version"));
    }

    #[test]
    fn import_selected_sections_keeps_local_passwords() {
        let f = export_settings(&cfg(), None, &all(), false, "", "0.6.0", "t").unwrap();
        let mut target = default_config();
        target.servers = vec![normalize_server(&json!({ "id": "anders", "host": "news.example.org", "username": "u1", "password": "lokal-pw" }))];
        target.download_dir = "/home/daniel/dl".into();
        let r = apply_import(&target, &f, "", &json!(["servers", "folders"]), &fake()).unwrap();
        assert_eq!(r.applied, vec!["servers", "folders"]);
        assert_eq!(r.config.servers[0].id, "s1");
        assert_eq!(r.config.servers[0].password, "lokal-pw");
        assert_eq!(r.config.download_dir, "/home/daniel/dl");
        assert_eq!(r.config.complete_dir, "/home/daniel/fertig");
        assert!(!r.config.post.cleanup_all);
        assert!(r.notes.iter().any(|n| n.contains("gibt es hier nicht")));
    }

    #[test]
    fn import_encrypted_with_secrets() {
        let mut src = cfg();
        src.post.script = "nachher.sh \"{dir}\"".into();
        src.tools.par2 = "/opt/par2".into();
        src.ui.host = "0.0.0.0".into();
        let f = export_settings(&src, None, &all(), true, "langes-passwort", "0.6.0", "t").unwrap();
        assert_eq!(preview_import(&f, "langes-passwort").unwrap()["warnings"].as_array().unwrap().len(), 3);
        assert!(apply_import(&default_config(), &f, "", &all(), &fake()).err().unwrap().msg.contains("verschlüsselt"));
        let r = apply_import(&default_config(), &f, "langes-passwort", &all(), &fake()).unwrap();
        assert_eq!(r.config.servers[0].password, "geheim-1");
        assert_eq!(r.config.indexers[0].api_key, "key-123");
        assert_eq!(r.config.ui.api_key, "sabkey0123456789abcdef");
        assert!(r.config.post.cleanup_all);
        assert_eq!(r.config.tools.par2, "");
    }

    /// Datei der früheren Node-Ausgabe (Beispiel, tests/fixtures/settings-node.json) lässt sich öffnen.
    #[test]
    fn opens_node_file() {
        let raw = include_str!("../../../tests/fixtures/settings-node.json");
        let f: Value = serde_json::from_str(raw).unwrap();
        let r = apply_import(&default_config(), &f, "test-passwort-123", &json!(["servers"]), &fake()).unwrap();
        assert_eq!(r.config.servers[0].password, "node-geheim");
    }
}
