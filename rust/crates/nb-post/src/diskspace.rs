//! Speicherplatz-Vorabprüfung: Passt ein Download (inkl. Entpacken) noch auf die Platte?
//! Reine Rechenlogik ohne Dateisystem – die Engine liefert die Zahlen, so ist alles testbar.
use std::path::Path;
use std::sync::LazyLock;

use regex::Regex;
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SpaceJob {
    pub id: String,
    /// hat schon Daten geladen
    pub started: bool,
    /// noch zu ladende Bytes
    pub remaining: u64,
    /// Größe der Nutzdaten (ohne par2)
    pub total: u64,
    /// davon Archive, die entpackt werden
    pub archive_bytes: u64,
    /// Nutzer hat „Trotzdem laden“ gewählt
    pub ignore: bool,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SpaceInput {
    /// in Warteschlangen-Reihenfolge, ohne pausierte/fertige
    pub jobs: Vec<SpaceJob>,
    /// frei im Download-(Temp-)Ordner
    pub free_download: u64,
    /// frei im Zielordner
    pub free_complete: u64,
    /// beide auf demselben Laufwerk
    pub same_volume: bool,
    /// Mindestreserve (Einstellung „Mindestens freier Speicher“)
    pub reserve: u64,
    pub extract: bool,
    pub delete_archives: bool,
}

/// Welches Laufwerk knapp ist.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SpaceWhere {
    Download,
    Complete,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SpaceVerdict {
    pub id: String,
    /// nicht starten bzw. anhalten
    pub block: bool,
    /// benötigt (Bytes, inkl. Reserve und Jobs davor)
    pub need: u64,
    /// frei auf dem knappen Laufwerk
    pub free: u64,
    pub r#where: SpaceWhere,
    /// Laden passt, nur das Entpacken wird knapp
    pub extract_only: bool,
}

/// Liefert für jeden Job, dessen Platz nicht reicht, ein Urteil (Jobs mit genug Platz fehlen).
pub fn plan_space(inp: &SpaceInput) -> Vec<SpaceVerdict> {
    let mut out = Vec::new();
    let ex = |j: &SpaceJob| if inp.extract { j.archive_bytes } else { 0 };
    let mut cum_dl: u64 = 0; // Wachstum durch Jobs davor (gleiches Laufwerk: bleibend; sonst: Temp-Daten)
    let mut cum_c: u64 = 0; // Zielordner (verschiedene Laufwerke)
    for j in &inp.jobs {
        if inp.same_volume {
            let load_need = cum_dl.saturating_add(j.remaining).saturating_add(inp.reserve);
            let peak_need = load_need.saturating_add(ex(j)); // beim Entpacken liegen Archiv und Inhalt gleichzeitig da
            if peak_need > inp.free_download {
                let load_fits = load_need <= inp.free_download;
                let block = !j.ignore && (!j.started || !load_fits);
                out.push(SpaceVerdict {
                    id: j.id.clone(),
                    block,
                    need: peak_need,
                    free: inp.free_download,
                    r#where: SpaceWhere::Download,
                    extract_only: load_fits,
                });
                if block {
                    continue; // wartet – belegt keinen Platz, kleinere Jobs dahinter dürfen laden
                }
            }
            let kept = if inp.extract && !inp.delete_archives { j.archive_bytes } else { 0 };
            cum_dl = cum_dl.saturating_add(j.remaining).saturating_add(kept);
        } else {
            let dl_need = cum_dl.saturating_add(j.remaining).saturating_add(inp.reserve);
            let c_need = cum_c.saturating_add(j.total).saturating_add(inp.reserve);
            let mut block = false;
            if dl_need > inp.free_download {
                block = !j.ignore;
                out.push(SpaceVerdict {
                    id: j.id.clone(),
                    block,
                    need: dl_need,
                    free: inp.free_download,
                    r#where: SpaceWhere::Download,
                    extract_only: false,
                });
            } else if c_need > inp.free_complete {
                block = !j.ignore && !j.started;
                out.push(SpaceVerdict {
                    id: j.id.clone(),
                    block,
                    need: c_need,
                    free: inp.free_complete,
                    r#where: SpaceWhere::Complete,
                    extract_only: true,
                });
            }
            if block {
                continue;
            }
            cum_dl = cum_dl.saturating_add(j.remaining);
            cum_c = cum_c.saturating_add(j.total);
        }
    }
    out
}

static ARCHIVE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)\.(rar|r[0-9]{2,3}|7z|zip|[0-9]{3}|tar|gz|bz2|xz)$").unwrap());
static PLAIN: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)\.(mkv|mp4|m4v|avi|mov|wmv|ts|m2ts|iso|img|bin|nfo|sfv|srr|srt|sub|idx|txt|jpg|jpeg|png|gif|mp3|flac|m4a|aac|ogg|wav|epub|pdf|cbr|cbz|exe|msi|nzb|par2|url)$").unwrap()
});

/// Wird diese Datei voraussichtlich entpackt? Verschleierte Namen zählen vorsichtshalber als Archiv.
pub fn looks_like_archive(name: Option<&str>) -> bool {
    let Some(name) = name.filter(|n| !n.is_empty()) else { return true };
    if ARCHIVE.is_match(name) {
        return true;
    }
    !PLAIN.is_match(name)
}

/// Freier Platz und Laufwerkskennung eines Ordners.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct VolumeInfo {
    pub free: u64,
    pub dev: u64,
}

/// Freier Platz und Laufwerkskennung eines Ordners (nicht vorhandene Ordner: nächster vorhandener Elternordner).
pub fn volume_info(dir: &Path) -> Option<VolumeInfo> {
    let mut d = std::path::absolute(dir).ok()?;
    for _ in 0..64 {
        if std::fs::metadata(&d).is_ok()
            && let (Some(free), Some(dev)) = (crate::sys::free_space(&d), crate::sys::device_id(&d))
        {
            return Some(VolumeInfo { free, dev });
        }
        d = d.parent()?.to_path_buf();
    }
    None
}
