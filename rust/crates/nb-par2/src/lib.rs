//! PAR2-Parser und Deobfuskierung (Umbenennen verschleierter Dateinamen anhand der par2-Metadaten).
//!
//! Portiert aus `src/par2.ts`. Der Parser ist tolerant: Müll, kaputte Pakete und abgeschnittene
//! Dateien werden übersprungen; alle Längen werden geprüft, es gibt keine Panics bei fremden Daten.
use std::collections::{HashMap, HashSet};
use std::fs::{self, File};
use std::io::{self, Read, Seek, SeekFrom};
use std::path::Path;
use std::sync::LazyLock;

use md5::{Digest, Md5};
use nb_core::Renamed;
use nb_core::util::sanitize_filename;
use regex::Regex;
use serde::{Deserialize, Serialize};

/// Fehler von nb-par2.
#[derive(Debug, thiserror::Error)]
pub enum Error {
    #[error("{0}")]
    Io(#[from] io::Error),
}

/// Ein Dateieintrag aus einem FileDesc-Paket.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Par2FileEntry {
    pub file_id: String,
    pub name: String,
    pub size: u64,
    pub md5: String,
    #[serde(rename = "md5_16k")]
    pub md5_16k: String,
}

/// Ergebnis des Parsers.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Par2Info {
    pub set_id: String,
    pub files: Vec<Par2FileEntry>,
    pub recovery_blocks: u32,
    pub is_par2: bool,
}

/// Ergebnis von [`parse_par2_file`]: wie [`Par2Info`] plus Exponent des ersten Recovery-Blocks.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Par2FileInfo {
    #[serde(flatten)]
    pub info: Par2Info,
    pub first_exponent: Option<u32>,
}

/// MD5 der ersten 16 KiB und Dateigröße.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Md5Head {
    pub md5: String,
    pub size: u64,
}

const MAGIC: &[u8; 8] = b"PAR2\0PKT";
const HEADER: u64 = 64;
/// FileDesc/Main-Pakete sind klein; alles darüber ist Müll.
const MAX_BODY: u64 = 4 * 1024 * 1024;
const TYPE_FILEDESC: &[u8; 16] = b"PAR 2.0\0FileDesc";
const TYPE_MAIN: &[u8; 16] = b"PAR 2.0\0Main\0\0\0\0";
const TYPE_RECV: &[u8; 16] = b"PAR 2.0\0RecvSlic";
const CHUNK: u64 = 64 * 1024;

trait Reader {
    fn size(&self) -> u64;
    /// Liest bis zu `len` Bytes ab `off` (kürzer am Dateiende oder bei Lesefehlern).
    fn read(&mut self, off: u64, len: u64) -> Vec<u8>;
}

struct SliceReader<'a>(&'a [u8]);

impl Reader for SliceReader<'_> {
    fn size(&self) -> u64 {
        self.0.len() as u64
    }
    fn read(&mut self, off: u64, len: u64) -> Vec<u8> {
        let size = self.0.len() as u64;
        if off >= size {
            return Vec::new();
        }
        let end = off.saturating_add(len).min(size);
        self.0[off as usize..end as usize].to_vec()
    }
}

struct FileReader {
    file: File,
    size: u64,
}

impl Reader for FileReader {
    fn size(&self) -> u64 {
        self.size
    }
    fn read(&mut self, off: u64, len: u64) -> Vec<u8> {
        let n = len.min(self.size.saturating_sub(off));
        if n == 0 || self.file.seek(SeekFrom::Start(off)).is_err() {
            return Vec::new();
        }
        let mut b = vec![0u8; n as usize];
        let mut got = 0usize;
        while got < b.len() {
            match self.file.read(&mut b[got..]) {
                Ok(0) => break,
                Ok(r) => got += r,
                Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
                Err(_) => break,
            }
        }
        b.truncate(got);
        b
    }
}

fn find_bytes(hay: &[u8], needle: &[u8]) -> Option<usize> {
    if needle.is_empty() || hay.len() < needle.len() {
        return None;
    }
    hay.windows(needle.len()).position(|w| w == needle)
}

fn find_magic(r: &mut dyn Reader, from: u64) -> Option<u64> {
    let mut pos = from;
    while pos.saturating_add(MAGIC.len() as u64) <= r.size() {
        let chunk = r.read(pos, CHUNK + MAGIC.len() as u64 - 1);
        if let Some(i) = find_bytes(&chunk, MAGIC) {
            return Some(pos + i as u64);
        }
        if (chunk.len() as u64) < CHUNK {
            return None;
        }
        pos += CHUNK;
    }
    None
}

fn decode_name(b: &[u8]) -> String {
    match std::str::from_utf8(b) {
        Ok(s) => s.to_string(),
        Err(_) => b.iter().map(|&c| c as char).collect(), // latin1
    }
}

fn u64_le(b: &[u8], at: usize) -> Option<u64> {
    let s = b.get(at..at + 8)?;
    Some(u64::from_le_bytes(s.try_into().ok()?))
}

fn u32_le(b: &[u8], at: usize) -> Option<u32> {
    let s = b.get(at..at + 4)?;
    Some(u32::from_le_bytes(s.try_into().ok()?))
}

fn scan(r: &mut dyn Reader) -> Par2FileInfo {
    let mut info = Par2Info::default();
    let mut first_exponent: Option<u32> = None;
    let mut seen: HashSet<String> = HashSet::new();
    let size = r.size();
    let mut next = find_magic(r, 0);
    while let Some(pos) = next {
        if pos.saturating_add(HEADER) > size {
            break;
        }
        let hdr = r.read(pos, HEADER);
        if hdr.len() < HEADER as usize || &hdr[0..8] != MAGIC {
            next = find_magic(r, pos + 1);
            continue;
        }
        let len = u64_le(&hdr, 8).unwrap_or(0);
        let fits = pos.checked_add(len).is_some_and(|e| e <= size);
        if len < HEADER || !len.is_multiple_of(4) || !fits {
            next = find_magic(r, pos + 1);
            continue;
        }
        let ptype = &hdr[48..64];
        let set_id = hex::encode(&hdr[32..48]);

        if ptype == TYPE_RECV {
            if len < HEADER + 4 {
                next = find_magic(r, pos + 1);
                continue;
            }
            if info.set_id.is_empty() {
                info.set_id = set_id;
            }
            info.is_par2 = true;
            info.recovery_blocks = info.recovery_blocks.saturating_add(1);
            if first_exponent.is_none() {
                first_exponent = u32_le(&r.read(pos + HEADER, 4), 0);
            }
            next = find_magic(r, pos + len);
            continue;
        }

        let body_len = len - HEADER;
        let small = ptype == TYPE_FILEDESC || ptype == TYPE_MAIN || body_len <= 64 * 1024;
        if !small || body_len > MAX_BODY {
            // Unbekannter/großer Pakettyp: nur überspringen, nicht prüfen
            if info.set_id.is_empty() {
                info.set_id = set_id;
            }
            info.is_par2 = true;
            next = find_magic(r, pos + len);
            continue;
        }
        let body = r.read(pos + HEADER, body_len);
        let mut h = Md5::new();
        h.update(&hdr[32..64]);
        h.update(&body);
        let md5 = h.finalize();
        if body.len() as u64 != body_len || md5.as_slice() != &hdr[16..32] {
            next = find_magic(r, pos + 1); // kaputtes Paket → nächstes Magic suchen
            continue;
        }
        if info.set_id.is_empty() {
            info.set_id = set_id;
        }
        info.is_par2 = true;
        if ptype == TYPE_FILEDESC && body.len() >= 56 {
            let file_id = hex::encode(&body[0..16]);
            if seen.insert(file_id.clone()) {
                let mut end = body.len();
                while end > 56 && body[end - 1] == 0 {
                    end -= 1;
                }
                info.files.push(Par2FileEntry {
                    file_id,
                    md5: hex::encode(&body[16..32]),
                    md5_16k: hex::encode(&body[32..48]),
                    size: u64_le(&body, 48).unwrap_or(0),
                    name: decode_name(&body[56..end]),
                });
            }
        }
        next = find_magic(r, pos + len);
    }
    Par2FileInfo { info, first_exponent }
}

/// Parst einen kompletten par2-Puffer. Tolerant: kaputte Pakete werden übersprungen.
pub fn parse_par2(buf: &[u8]) -> Par2Info {
    scan(&mut SliceReader(buf)).info
}

/// Wie [`parse_par2`], liest aber nur Paket-Header/FileDesc von der Platte (große Volumes bleiben ungelesen).
pub fn parse_par2_file(path: &Path) -> Result<Par2FileInfo, Error> {
    let file = File::open(path)?;
    let size = file.metadata()?.len();
    Ok(scan(&mut FileReader { file, size }))
}

/// true, wenn die Datei mit dem par2-Magic beginnt.
pub fn is_par2_file(path: &Path) -> bool {
    let Ok(mut f) = File::open(path) else { return false };
    let mut b = [0u8; 8];
    let mut got = 0;
    while got < 8 {
        match f.read(&mut b[got..]) {
            Ok(0) => break,
            Ok(n) => got += n,
            Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
            Err(_) => return false,
        }
    }
    got == 8 && &b == MAGIC
}

/// MD5 der ersten 16 KiB (bei kleineren Dateien der ganzen Datei).
pub fn md5_first_16k(path: &Path) -> io::Result<Md5Head> {
    let mut f = File::open(path)?;
    let mut b = vec![0u8; 16384];
    let mut got = 0;
    while got < b.len() {
        match f.read(&mut b[got..]) {
            Ok(0) => break,
            Ok(n) => got += n,
            Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
            Err(e) => return Err(e),
        }
    }
    let size = f.metadata()?.len();
    Ok(Md5Head { md5: hex::encode(Md5::digest(&b[..got])), size })
}

/// (Gerät, Dateinummer) ohne Symlinks zu folgen; None, wenn unbekannt.
#[cfg(unix)]
fn file_key(p: &Path) -> io::Result<(u64, u64)> {
    use std::os::unix::fs::MetadataExt;
    let m = fs::symlink_metadata(p)?;
    Ok((m.dev(), m.ino()))
}

#[cfg(windows)]
fn file_key(p: &Path) -> io::Result<(u64, u64)> {
    use std::os::windows::fs::OpenOptionsExt;
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Storage::FileSystem::{
        BY_HANDLE_FILE_INFORMATION, FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OPEN_REPARSE_POINT, GetFileInformationByHandle,
    };
    let f = fs::OpenOptions::new()
        .access_mode(0)
        .share_mode(7)
        .custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT)
        .open(p)?;
    // SAFETY: gültiges Handle aus `f`, Zeiger auf lokale, vollständig initialisierte Struktur.
    let mut info: BY_HANDLE_FILE_INFORMATION = unsafe { std::mem::zeroed() };
    let ok = unsafe { GetFileInformationByHandle(f.as_raw_handle() as _, &mut info) };
    if ok == 0 {
        return Err(io::Error::last_os_error());
    }
    let ino = ((info.nFileIndexHigh as u64) << 32) | info.nFileIndexLow as u64;
    Ok((info.dwVolumeSerialNumber as u64, ino))
}

#[cfg(not(any(unix, windows)))]
fn file_key(_p: &Path) -> io::Result<(u64, u64)> {
    Err(io::Error::other("nicht unterstützt"))
}

fn exists(p: &Path) -> bool {
    fs::symlink_metadata(p).is_ok()
}

/// Benennt um, ohne je eine andere Datei zu überschreiben. Reine Groß-/Kleinschreibungs-Änderungen laufen über einen Temp-Namen.
pub fn safe_rename(dir: &Path, from: &str, to: &str) -> io::Result<bool> {
    if from == to {
        return Ok(false);
    }
    let a = dir.join(from);
    let b = dir.join(to);
    if from.to_lowercase() == to.to_lowercase() {
        if let (Ok(sb), Ok(sa)) = (file_key(&b), file_key(&a))
            && (sb != sa || sa.1 == 0)
        {
            return Ok(false); // andere Datei
        }
        let tmp = format!("{from}.neobinz-{}.tmp", nb_core::config::random_hex(4));
        fs::rename(&a, dir.join(&tmp))?;
        fs::rename(dir.join(&tmp), &b)?;
        return Ok(true);
    }
    if exists(&b) {
        return Ok(false);
    }
    fs::rename(&a, &b)?;
    Ok(true)
}

static RE_NUM3: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\.[0-9]{3}$").unwrap());
static RE_EXT: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\.[A-Za-z0-9]{1,5}$").unwrap());
static RE_PART: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)\.part[0-9]+$").unwrap());
static RE_HEX12: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)^[0-9a-f]{12,}$").unwrap());
static RE_OBF: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[A-Za-z0-9_-]{20,}$").unwrap());
static RE_PAR2NAME: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)^(.*?)(\.vol[0-9]+\+[0-9]+)?\.par2$").unwrap());

/// Basisname einer Release aus einem Dateinamen: ohne .001/.partNN/Endung.
pub fn release_base(name: &str) -> String {
    let s = RE_NUM3.replace(name, "");
    let s = RE_EXT.replace(&s, "");
    let s = RE_PART.replace(&s, "");
    if s.is_empty() { name.to_string() } else { s.into_owned() }
}

fn common_prefix(names: &[&str]) -> String {
    let Some(first) = names.first() else { return String::new() };
    let mut p: String = first.to_string();
    for n in names {
        while !n.starts_with(p.as_str()) {
            p.pop();
        }
    }
    p.trim_end_matches([' ', '.', '_', '-']).to_string()
}

fn looks_obfuscated_stem(stem: &str) -> bool {
    RE_HEX12.is_match(stem) || RE_OBF.is_match(stem)
}

/// Dateinamen (UTF-8) im Ordner, nur echte Dateien, sortiert.
fn list_files(dir: &Path) -> io::Result<Vec<String>> {
    let mut out = Vec::new();
    for e in fs::read_dir(dir)? {
        let Ok(e) = e else { continue };
        let Ok(ft) = e.file_type() else { continue };
        if !ft.is_file() {
            continue;
        }
        if let Ok(n) = e.file_name().into_string() {
            out.push(n);
        }
    }
    out.sort();
    Ok(out)
}

struct Par2Item {
    name: String,
    info: Par2FileInfo,
}

/// Stellt verschleierte Dateinamen anhand der par2-Metadaten wieder her und benennt die par2-Dateien selbst passend um.
pub fn deobfuscate(dir: &Path, log: &mut dyn FnMut(&str)) -> io::Result<Vec<Renamed>> {
    let mut renames: Vec<Renamed> = Vec::new();
    let names = list_files(dir)?;

    let mut par2_files: Vec<Par2Item> = Vec::new();
    let mut data_files: Vec<String> = Vec::new();
    for n in names {
        let p = dir.join(&n);
        if is_par2_file(&p) {
            match parse_par2_file(&p) {
                Ok(info) => par2_files.push(Par2Item { name: n, info }),
                Err(_) => log(&format!("par2 nicht lesbar: {n}")),
            }
        } else {
            data_files.push(n);
        }
    }
    if par2_files.is_empty() {
        return Ok(renames);
    }

    // Alle Einträge sammeln, nach md5_16k indizieren
    let mut by_hash: HashMap<String, Vec<Par2FileEntry>> = HashMap::new();
    let mut known: HashSet<String> = HashSet::new();
    for p in &par2_files {
        for e in &p.info.info.files {
            if !known.insert(e.file_id.clone()) {
                continue;
            }
            by_hash.entry(e.md5_16k.clone()).or_default().push(e.clone());
        }
    }

    let mut used: HashSet<String> = HashSet::new();
    let mut hashed: Vec<(String, Md5Head)> = Vec::new();
    for n in &data_files {
        // gesperrt/verschwunden → ignorieren
        if let Ok(h) = md5_first_16k(&dir.join(n))
            && h.size > 0
            && by_hash.contains_key(&h.md5)
        {
            hashed.push((n.clone(), h));
        }
    }
    let correct = |x: &Par2FileEntry, name: &str, size: u64| x.size == size && sanitize_filename(&x.name, "datei") == name;
    // Schon korrekt benannte Dateien zuerst reservieren
    for (name, h) in &hashed {
        let Some(entries) = by_hash.get(&h.md5) else { continue };
        if let Some(e) = entries.iter().find(|x| !used.contains(&x.file_id) && correct(x, name, h.size)) {
            used.insert(e.file_id.clone());
        }
    }
    for (name, h) in &hashed {
        let Some(entries) = by_hash.get(&h.md5) else { continue };
        if entries.iter().any(|x| used.contains(&x.file_id) && correct(x, name, h.size)) {
            continue;
        }
        let Some(e) = entries.iter().find(|x| !used.contains(&x.file_id) && x.size == h.size) else { continue };
        used.insert(e.file_id.clone());
        let target = sanitize_filename(&e.name, "datei");
        if &target == name {
            continue;
        }
        match safe_rename(dir, name, &target) {
            Ok(true) => {
                log(&format!("Umbenannt: {name} → {target}"));
                renames.push(Renamed { from: name.clone(), to: target });
            }
            Ok(false) => log(&format!("Umbenennen übersprungen (Ziel existiert): {name} → {target}")),
            Err(err) => log(&format!("Umbenennen fehlgeschlagen: {name} → {target} ({err})")),
        }
    }

    // par2-Dateien selbst umbenennen (Gruppen nach Set-ID, in Reihenfolge des ersten Auftretens)
    let mut sets: Vec<(String, Vec<usize>)> = Vec::new();
    for (i, p) in par2_files.iter().enumerate() {
        match sets.iter_mut().find(|(id, _)| *id == p.info.info.set_id) {
            Some((_, l)) => l.push(i),
            None => sets.push((p.info.info.set_id.clone(), vec![i])),
        }
    }
    for (_, group) in &sets {
        // fileId → Eintrag; spätere überschreiben den Wert, die Position bleibt die des ersten Auftretens
        let mut list: Vec<&Par2FileEntry> = Vec::new();
        let mut pos: HashMap<&str, usize> = HashMap::new();
        for &gi in group {
            for e in &par2_files[gi].info.info.files {
                match pos.get(e.file_id.as_str()) {
                    Some(&at) => list[at] = e,
                    None => {
                        pos.insert(e.file_id.as_str(), list.len());
                        list.push(e);
                    }
                }
            }
        }
        let Some(mut largest) = list.first().copied() else { continue };
        for &e in &list {
            if e.size > largest.size {
                largest = e;
            }
        }
        let mut base = sanitize_filename(&release_base(&largest.name), "datei");
        if list.len() > 1 && RE_HEX12.is_match(&base) {
            let names: Vec<&str> = list.iter().map(|e| e.name.as_str()).collect();
            base = sanitize_filename(&common_prefix(&names), &base);
        }
        let mut sorted: Vec<usize> = group.clone();
        sorted.sort_by_key(|&i| par2_files[i].info.info.recovery_blocks);
        let mut index_taken = false;
        for (k, &pi) in sorted.iter().enumerate() {
            let p = &par2_files[pi];
            let lower = p.name.to_lowercase();
            let m = RE_PAR2NAME.captures(&p.name);
            let stem = m.as_ref().and_then(|c| c.get(1)).map(|g| g.as_str()).unwrap_or(&p.name);
            let obfuscated = !lower.ends_with(".par2") || (m.is_some() && looks_obfuscated_stem(stem));
            let target = if !index_taken && k == 0 {
                index_taken = true;
                format!("{base}.par2")
            } else if p.info.info.recovery_blocks > 0 {
                format!(
                    "{base}.vol{:02}+{:02}.par2",
                    p.info.first_exponent.unwrap_or(0),
                    p.info.info.recovery_blocks
                )
            } else {
                continue;
            };
            if !obfuscated {
                continue;
            }
            let target = sanitize_filename(&target, "datei");
            if target == p.name {
                continue;
            }
            match safe_rename(dir, &p.name, &target) {
                Ok(true) => {
                    log(&format!("par2 umbenannt: {} → {target}", p.name));
                    renames.push(Renamed { from: p.name.clone(), to: target });
                }
                Ok(false) => {}
                Err(err) => log(&format!("par2-Umbenennen fehlgeschlagen: {} ({err})", p.name)),
            }
        }
    }
    Ok(renames)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn common_prefix_trims_separators() {
        assert_eq!(common_prefix(&["Film.Name.part01.rar", "Film.Name.part02.rar"]), "Film.Name.part0");
        assert_eq!(common_prefix(&["abc.x", "abd.y"]), "ab");
        assert_eq!(common_prefix(&["Film - a", "Film - b"]), "Film");
        assert_eq!(common_prefix(&[]), "");
    }

    #[test]
    fn obfuscated_stems() {
        assert!(looks_obfuscated_stem("0123456789abcdef"));
        assert!(looks_obfuscated_stem("Abcdefghijklmnopqrstuvwxyz"));
        assert!(!looks_obfuscated_stem("Release.Name"));
    }
}
