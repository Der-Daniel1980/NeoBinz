//! yEnc-Dekoder und -Encoder (Port von yenc.ts).
//!
//! Der Dekoder ist Hot-Path-Code: ein Durchlauf, vorallozierter Ausgabepuffer, SIMD-Suche
//! nach Sonderzeichen (memchr) und Blockumrechnung der Läufe dazwischen.

use memchr::{memchr, memchr3, memmem};

use crate::js::{is_latin1_space, js_trim_end, parse_hex_u32, parse_int_bytes};

/// Fehler beim Dekodieren (z. B. kein `=ybegin`).
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
#[error("{message}")]
pub struct YencError {
    pub message: String,
}

impl YencError {
    /// Neuer Fehler mit Meldung.
    pub fn new(message: impl Into<String>) -> Self {
        Self { message: message.into() }
    }
}

/// Ein dekodierter yEnc-Teil.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct YencPart {
    /// Dateiname aus `=ybegin`
    pub name: String,
    /// Gesamtgröße der Datei (`=ybegin size`)
    pub file_size: u64,
    /// `=ybegin part`
    pub part: Option<u32>,
    /// `=ybegin total`
    pub total: Option<u32>,
    /// 1-basiert, aus `=ypart` (bei Single-Part: 1)
    pub begin: u64,
    /// inklusiv, aus `=ypart` (bei Single-Part: file_size)
    pub end: u64,
    /// dekodierte Bytes
    pub data: Vec<u8>,
    /// `None` = keine CRC im `=yend`; `Some(false)` auch bei fehlendem `=yend` oder Größenfehler
    pub crc_ok: Option<bool>,
}

/// `(?:^|\s)key=(\S*)` auf einer latin1-Zeile.
fn field<'a>(line: &'a [u8], key: &str) -> Option<&'a [u8]> {
    let mut pat = Vec::with_capacity(key.len() + 1);
    pat.extend_from_slice(key.as_bytes());
    pat.push(b'=');
    for idx in memmem::find_iter(line, &pat) {
        if idx == 0 || is_latin1_space(line[idx - 1]) {
            let start = idx + pat.len();
            let len = line[start..].iter().position(|&b| is_latin1_space(b)).unwrap_or(line.len() - start);
            return Some(&line[start..start + len]);
        }
    }
    None
}

fn int_field(line: &[u8], key: &str) -> Option<i64> {
    field(line, key).and_then(parse_int_bytes)
}

fn hex_field(line: &[u8], key: &str) -> Option<u32> {
    field(line, key).and_then(parse_hex_u32)
}

/// Position des LF ab `start` oder Pufferende.
#[inline]
fn line_end(buf: &[u8], start: usize) -> usize {
    memchr(b'\n', &buf[start..]).map_or(buf.len(), |k| start + k)
}

#[inline]
fn push_run(out: &mut Vec<u8>, run: &[u8]) {
    out.extend(run.iter().map(|&b| b.wrapping_sub(42)));
}

/// Dekodiert einen yEnc-Artikelrumpf (ohne Dot-Stuffing, CRLF oder LF). Müll vor `=ybegin`
/// wird ignoriert; ein fehlendes `=yend` liefert die Daten mit `crc_ok = Some(false)`.
pub fn decode_yenc(body: &[u8]) -> Result<YencPart, YencError> {
    let len = body.len();

    // ---- =ybegin finden (am Zeilenanfang; Müll davor ignorieren) ----
    let begin_at = memmem::find_iter(body, b"=ybegin ")
        .find(|&idx| idx == 0 || body[idx - 1] == b'\n')
        .ok_or_else(|| YencError::new("Kein yEnc-Header (=ybegin) im Artikel gefunden"))?;

    let mut le = line_end(body, begin_at);
    let line = &body[begin_at..le];
    let (name, head) = match memmem::find(line, b" name=") {
        Some(ni) => {
            let raw = String::from_utf8_lossy(&line[ni + 6..]);
            let name = js_trim_end(raw.trim_end_matches(['\r', '\n'])).to_string();
            (name, &line[..ni])
        }
        None => (String::new(), line),
    };
    let file_size = int_field(head, "size").and_then(|n| u64::try_from(n).ok()).unwrap_or(0);
    let part_raw = int_field(head, "part");
    let part = part_raw.and_then(|n| u32::try_from(n).ok());
    let total = int_field(head, "total").and_then(|n| u32::try_from(n).ok());

    let mut i = (le + 1).min(len);
    let mut begin = 1u64;
    let mut end = file_size;

    // ---- optional =ypart ----
    if i + 7 <= len && &body[i..i + 7] == b"=ypart " {
        le = line_end(body, i);
        let l = &body[i..le];
        begin = int_field(l, "begin").and_then(|n| u64::try_from(n).ok()).unwrap_or(1);
        end = int_field(l, "end").and_then(|n| u64::try_from(n).ok()).unwrap_or(file_size);
        i = (le + 1).min(len);
    }

    // ---- Daten dekodieren (ein Durchlauf, vorallozierter Ausgabepuffer) ----
    let mut out: Vec<u8> = Vec::with_capacity(len - i);
    let mut yend: Option<&[u8]> = None;

    'lines: loop {
        // Am Zeilenanfang: Steuerzeile?
        if i + 1 < len && body[i] == b'=' && body[i + 1] == b'y' {
            le = line_end(body, i);
            let l = &body[i..le];
            if l.starts_with(b"=yend") {
                yend = Some(l);
                break;
            }
            i = (le + 1).min(len); // unbekannte/doppelte Steuerzeile überspringen
            continue;
        }
        // Zeile dekodieren
        loop {
            let Some(k) = memchr3(b'=', b'\n', b'\r', &body[i..]) else {
                push_run(&mut out, &body[i..]);
                break 'lines; // Pufferende
            };
            let p = i + k;
            push_run(&mut out, &body[i..p]);
            match body[p] {
                b'\n' => {
                    i = p + 1;
                    continue 'lines;
                }
                b'\r' => i = p + 1,
                _ => {
                    // Escape
                    if p + 1 >= len {
                        break 'lines;
                    }
                    out.push(body[p + 1].wrapping_sub(106)); // -64 -42
                    i = p + 2;
                }
            }
        }
    }

    let mut result = YencPart { name, file_size, part, total, begin, end, data: out, crc_ok: Some(false) };
    let Some(yend) = yend else {
        return Ok(result); // fehlendes =yend → unvollständig
    };

    // ---- =yend auswerten ----
    let size = int_field(yend, "size");
    let expected = if part_raw.is_some() {
        hex_field(yend, "pcrc32")
    } else {
        hex_field(yend, "crc32").or_else(|| hex_field(yend, "pcrc32"))
    };
    let mut ok = expected.map(|e| crc32fast::hash(&result.data) == e);
    if let Some(s) = size
        && i128::from(s) != result.data.len() as i128
    {
        ok = Some(false);
    }
    result.crc_ok = ok;
    Ok(result)
}

/// Optionen für [`encode_yenc`].
#[derive(Debug, Clone, Default)]
pub struct YencEncodeOptions {
    pub name: String,
    pub file_size: u64,
    /// gesetzt = Multipart (mit `=ypart` und `pcrc32`)
    pub part: Option<u32>,
    pub total: Option<u32>,
    /// 1-basiert (Standard 1)
    pub begin: Option<u64>,
    /// Standard 128, mindestens 8
    pub line_length: Option<usize>,
}

/// yEnc-Encoder (für Tests/Mockserver). Liefert den vollständigen Artikelrumpf mit CRLF.
pub fn encode_yenc(data: &[u8], opts: &YencEncodeOptions) -> Vec<u8> {
    let line_length = opts.line_length.unwrap_or(128).max(8);
    let len = data.len();
    let multi = opts.part.is_some();
    let begin = opts.begin.unwrap_or(1);

    let mut header = String::from("=ybegin ");
    if let Some(p) = opts.part {
        header.push_str(&format!("part={p} "));
    }
    if let Some(t) = opts.total {
        header.push_str(&format!("total={t} "));
    }
    header.push_str(&format!("line={line_length} size={} name={}\r\n", opts.file_size, opts.name));
    if multi {
        header.push_str(&format!("=ypart begin={begin} end={}\r\n", i128::from(begin) + len as i128 - 1));
    }
    let crc = crc32fast::hash(data);
    let trailer = match opts.part {
        Some(p) => format!("=yend size={len} part={p} pcrc32={crc:08x}\r\n"),
        None => format!("=yend size={len} crc32={crc:08x}\r\n"),
    };

    let mut out = Vec::with_capacity(header.len() + len * 2 + len.div_ceil(line_length - 1) * 2 + trailer.len() + 16);
    out.extend_from_slice(header.as_bytes());
    let mut col = 0usize;
    for (i, &b) in data.iter().enumerate() {
        let c = b.wrapping_add(42);
        let critical = c == 0
            || c == 10
            || c == 13
            || c == 61
            || ((c == 9 || c == 32) && (col == 0 || col >= line_length - 1 || i == len - 1))
            || (c == 46 && col == 0);
        if critical {
            out.push(61);
            out.push(c.wrapping_add(64));
            col += 2;
        } else {
            out.push(c);
            col += 1;
        }
        if col >= line_length {
            out.extend_from_slice(b"\r\n");
            col = 0;
        }
    }
    if col > 0 {
        out.extend_from_slice(b"\r\n");
    }
    out.extend_from_slice(trailer.as_bytes());
    out
}
