//! Tolerantes, handgeschriebenes XML-Scanning für NZB-Dateien (Port von nzb.ts).
//!
//! Der Tokenizer bildet den globalen Regex der TS-Ausgabe nach: Kommentare, CDATA,
//! Prozessoranweisungen, DOCTYPE sowie Start-/End-Tags. Textinhalt wird nur für die Elemente
//! gesammelt, die ihn brauchen (segment, group, meta).

use std::borrow::Cow;
use std::sync::LazyLock;

use memchr::{memchr, memmem};
use nb_core::types::{NzbDocument, NzbFile, NzbSegment};
use regex::Regex;

use crate::js::{is_js_space, js_trim, parse_int};
use crate::{Error, Result};

enum Token<'a> {
    /// Kommentar, Prozessoranweisung, DOCTYPE
    Skip,
    Cdata(&'a str),
    Tag { end: bool, name: &'a str, attrs: &'a str },
}

/// Sucht ab `quote + 1` das schließende Anführungszeichen; liefert die Position danach.
fn skip_quoted(b: &[u8], quote: usize) -> Option<usize> {
    let q = b[quote];
    memchr(q, &b[quote + 1..]).map(|k| quote + 1 + k + 1)
}

/// `((?:"[^"]*"|'[^']*'|[^>"'])*)>` ab `i`: Position des abschließenden `>`.
fn scan_tag_rest(b: &[u8], mut i: usize) -> Option<usize> {
    loop {
        match *b.get(i)? {
            b'>' => return Some(i),
            b'"' | b'\'' => i = skip_quoted(b, i)?,
            _ => i += 1,
        }
    }
}

/// Versucht, an Position `p` (ein `<`) ein Token zu erkennen. Liefert Token und Endposition.
fn match_at(xml: &str, p: usize) -> Option<(Token<'_>, usize)> {
    let b = xml.as_bytes();
    let rest = &b[p..];
    // <!-- ... -->
    if rest.starts_with(b"<!--")
        && let Some(k) = memmem::find(&rest[4..], b"-->")
    {
        return Some((Token::Skip, p + 4 + k + 3));
    }
    // <![CDATA[ ... ]]>  (Regex mit /i)
    if rest.len() >= 9
        && rest[..9].eq_ignore_ascii_case(b"<![CDATA[")
        && let Some(k) = memmem::find(&rest[9..], b"]]>")
    {
        return Some((Token::Cdata(&xml[p + 9..p + 9 + k]), p + 9 + k + 3));
    }
    // <? ... ?>
    if rest.starts_with(b"<?")
        && let Some(k) = memmem::find(&rest[2..], b"?>")
    {
        return Some((Token::Skip, p + 2 + k + 2));
    }
    // <!DOCTYPE (?:[^>[]|\[[\s\S]*?\])* >
    if rest.len() >= 9 && rest[..9].eq_ignore_ascii_case(b"<!DOCTYPE") {
        let mut i = p + 9;
        let found = loop {
            match b.get(i) {
                None => break None,
                Some(b'>') => break Some(i + 1),
                Some(b'[') => match memchr(b']', &b[i + 1..]) {
                    Some(k) => i = i + 1 + k + 1,
                    None => break None,
                },
                Some(_) => i += 1,
            }
        };
        if let Some(end) = found {
            return Some((Token::Skip, end));
        }
    }
    // <(\/?)([^\s/>]+)((?:"[^"]*"|'[^']*'|[^>"'])*)>
    let mut i = p + 1;
    let end = b.get(i) == Some(&b'/');
    if end {
        i += 1;
    }
    let name_start = i;
    let mut name_end = i;
    let mut quotes: Vec<usize> = Vec::new();
    for (off, c) in xml[name_start..].char_indices() {
        if c == '/' || c == '>' || is_js_space(c) {
            break;
        }
        if c == '"' || c == '\'' {
            quotes.push(name_start + off);
        }
        name_end = name_start + off + c.len_utf8();
    }
    if name_end == name_start {
        return None;
    }
    // Gieriger Name zuerst; scheitert der Rest, kürzt der Regex den Namen (Backtracking).
    // Unterschiedliche Ergebnisse gibt es nur an Anführungszeichen im Namen.
    let mut cut = name_end;
    let mut q = quotes.len();
    loop {
        if let Some(gt) = scan_tag_rest(b, cut) {
            return Some((Token::Tag { end, name: &xml[name_start..cut], attrs: &xml[cut..gt] }, gt + 1));
        }
        if q == 0 {
            return None;
        }
        q -= 1;
        cut = quotes[q];
        if cut == name_start {
            return None;
        }
    }
}

/// Nächstes Token ab `from`: (Startposition, Token, Endposition).
fn next_token(xml: &str, mut from: usize) -> Option<(usize, Token<'_>, usize)> {
    let b = xml.as_bytes();
    while from < b.len() {
        let lt = from + memchr(b'<', &b[from..])?;
        if let Some((tok, end)) = match_at(xml, lt) {
            return Some((lt, tok, end));
        }
        from = lt + 1;
    }
    None
}

/// `&(?:#[xX]([0-9a-fA-F]+)|#([0-9]+)|(amp|lt|gt|quot|apos));`
fn decode_entities(s: &str) -> Cow<'_, str> {
    if !s.contains('&') {
        return Cow::Borrowed(s);
    }
    let b = s.as_bytes();
    let mut out = String::with_capacity(s.len());
    let mut last = 0;
    let mut i = 0;
    while let Some(k) = memchr(b'&', &b[i..]) {
        let amp = i + k;
        out.push_str(&s[last..amp]);
        match match_entity(&b[amp + 1..]) {
            Some((len, repl)) => {
                let end = amp + 1 + len;
                match repl {
                    Some(c) => out.push(c),
                    None => out.push_str(&s[amp..end]),
                }
                last = end;
                i = end;
            }
            None => {
                out.push('&');
                last = amp + 1;
                i = amp + 1;
            }
        }
    }
    out.push_str(&s[last..]);
    Cow::Owned(out)
}

/// Erkennt eine Entity nach dem `&`. Liefert (Länge inkl. `;`, Zeichen oder `None` = unverändert lassen).
fn match_entity(b: &[u8]) -> Option<(usize, Option<char>)> {
    for (name, c) in [("amp;", '&'), ("lt;", '<'), ("gt;", '>'), ("quot;", '"'), ("apos;", '\'')] {
        if b.starts_with(name.as_bytes()) {
            return Some((name.len(), Some(c)));
        }
    }
    if b.first() != Some(&b'#') {
        return None;
    }
    let hex = matches!(b.get(1), Some(b'x' | b'X'));
    let start = if hex { 2 } else { 1 };
    let mut i = start;
    let mut cp: u64 = 0;
    while let Some(&d) = b.get(i) {
        let v = if hex {
            match d {
                b'0'..=b'9' => d - b'0',
                b'a'..=b'f' => d - b'a' + 10,
                b'A'..=b'F' => d - b'A' + 10,
                _ => break,
            }
        } else if d.is_ascii_digit() {
            d - b'0'
        } else {
            break;
        };
        cp = cp.saturating_mul(if hex { 16 } else { 10 }).saturating_add(u64::from(v));
        i += 1;
    }
    if i == start || b.get(i) != Some(&b';') {
        return None;
    }
    let len = i + 1;
    let c = u32::try_from(cp).ok().and_then(char::from_u32);
    Some((len, c))
}

/// Attribute eines Start-Tags; spätere Duplikate überschreiben frühere.
struct Attrs(Vec<(String, String)>);

impl Attrs {
    fn get(&self, key: &str) -> Option<&str> {
        self.0.iter().rev().find(|(k, _)| k == key).map(|(_, v)| v.as_str())
    }
}

fn is_key_char(c: char) -> bool {
    !(c == '=' || c == '/' || is_js_space(c))
}

fn skip_ws(s: &str, mut i: usize) -> usize {
    while let Some(c) = s[i..].chars().next() {
        if !is_js_space(c) {
            break;
        }
        i += c.len_utf8();
    }
    i
}

/// `([^\s=/]+)\s*=\s*(?:"([^"]*)"|'([^']*)')` global.
fn parse_attrs(src: &str) -> Attrs {
    let mut attrs = Vec::new();
    if !src.contains('=') {
        return Attrs(attrs);
    }
    let b = src.as_bytes();
    let mut i = 0;
    while let Some(c) = src[i..].chars().next() {
        if !is_key_char(c) {
            i += c.len_utf8();
            continue;
        }
        let ks = i;
        let mut ke = i;
        for (off, c) in src[ks..].char_indices() {
            if !is_key_char(c) {
                break;
            }
            ke = ks + off + c.len_utf8();
        }
        let mut k = skip_ws(src, ke);
        if b.get(k) == Some(&b'=') {
            k = skip_ws(src, k + 1);
            if matches!(b.get(k), Some(b'"' | b'\''))
                && let Some(after) = skip_quoted(b, k)
            {
                let raw_key = &src[ks..ke];
                let key = raw_key[raw_key.rfind(':').map_or(0, |p| p + 1)..].to_lowercase();
                let value = decode_entities(&src[k + 1..after - 1]).into_owned();
                attrs.push((key, value));
                i = after;
                continue;
            }
        }
        // Ein Treffer ab einer späteren Position innerhalb des Schlüssels scheitert genauso.
        i = ke;
    }
    Attrs(attrs)
}

fn clean_message_id(raw: &str) -> &str {
    let mut id = js_trim(raw);
    if let Some(s) = id.strip_prefix('<') {
        id = s;
    }
    if let Some(s) = id.strip_suffix('>') {
        id = s;
    }
    js_trim(id)
}

fn finish_segments(segs: Vec<NzbSegment>) -> Vec<NzbSegment> {
    if segs.windows(2).all(|w| w[1].number > w[0].number) {
        return segs;
    }
    let mut copy = segs;
    copy.sort_by_key(|s| s.number); // stabil: erstes Vorkommen bleibt vorn
    copy.dedup_by_key(|s| s.number);
    copy
}

fn local_name(raw: &str) -> &str {
    &raw[raw.rfind(':').map_or(0, |p| p + 1)..]
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Cap {
    Segment,
    Group,
    Meta,
}

fn invalid(msg: &str) -> Error {
    Error::InvalidNzb(msg.to_string())
}

/// Liest eine NZB-Datei (XML als Text). Tolerant gegenüber Namespaces, CDATA, Kommentaren,
/// Entities und abgeschnittenen Dateien; Segmente werden sortiert und Duplikate entfernt.
pub fn parse_nzb(xml: &str) -> Result<NzbDocument> {
    let xml = xml.strip_prefix('\u{feff}').unwrap_or(xml);
    if js_trim(xml).is_empty() {
        return Err(invalid("Ungültiges NZB: Datei ist leer"));
    }

    let mut meta: Vec<(String, Vec<String>)> = Vec::new();
    let mut files: Vec<NzbFile> = Vec::new();
    let mut saw_root = false;
    let mut cur: Option<NzbFile> = None;

    let mut capturing: Option<Cap> = None;
    let mut text_buf = String::new();
    let mut cap_attrs = Attrs(Vec::new());
    let mut last_end = 0usize;
    let mut seq: u32 = 0;

    let mut pos = 0usize;
    while let Some((start, tok, end)) = next_token(xml, pos) {
        pos = end;
        if capturing.is_some() && start > last_end {
            text_buf.push_str(&decode_entities(&xml[last_end..start]));
        }
        last_end = end;

        let (is_end, raw_name, attr_src) = match tok {
            Token::Skip => continue,
            Token::Cdata(c) => {
                if capturing.is_some() {
                    text_buf.push_str(c);
                }
                continue;
            }
            Token::Tag { end, name, attrs } => (end, name, attrs),
        };
        let name = local_name(raw_name);
        let cap_of_name = if name.eq_ignore_ascii_case("segment") {
            Some(Cap::Segment)
        } else if name.eq_ignore_ascii_case("group") {
            Some(Cap::Group)
        } else if name.eq_ignore_ascii_case("meta") {
            Some(Cap::Meta)
        } else {
            None
        };

        if is_end {
            if capturing.is_some() && capturing == cap_of_name {
                let text = std::mem::take(&mut text_buf);
                capturing = None;
                match cap_of_name {
                    Some(Cap::Segment) => {
                        let id = clean_message_id(&text);
                        if let Some(f) = cur.as_mut()
                            && !id.is_empty()
                        {
                            seq = seq.wrapping_add(1);
                            let number = cap_attrs
                                .get("number")
                                .and_then(parse_int)
                                .and_then(|n| u32::try_from(n).ok())
                                .unwrap_or(seq);
                            let bytes = cap_attrs
                                .get("bytes")
                                .and_then(parse_int)
                                .and_then(|n| u64::try_from(n).ok())
                                .unwrap_or(0);
                            f.segments.push(NzbSegment { number, bytes, message_id: id.to_string() });
                        }
                    }
                    Some(Cap::Group) => {
                        let g = js_trim(&text);
                        if let Some(f) = cur.as_mut()
                            && !g.is_empty()
                        {
                            f.groups.push(g.to_string());
                        }
                    }
                    Some(Cap::Meta) => {
                        let key = js_trim(cap_attrs.get("type").unwrap_or("")).to_lowercase();
                        if !key.is_empty() && cur.is_none() {
                            let value = js_trim(&text).to_string();
                            match meta.iter_mut().find(|(k, _)| *k == key) {
                                Some((_, v)) => v.push(value),
                                None => meta.push((key, vec![value])),
                            }
                        }
                    }
                    None => {}
                }
            } else if name.eq_ignore_ascii_case("file")
                && let Some(f) = cur.take()
            {
                files.push(f);
            }
            continue;
        }

        // Start-Tag (evtl. selbstschließend)
        let self_closing = attr_src.ends_with('/');
        if name.eq_ignore_ascii_case("nzb") {
            saw_root = true;
        } else if name.eq_ignore_ascii_case("file") {
            let a = parse_attrs(attr_src);
            let f = NzbFile {
                subject: a.get("subject").unwrap_or("").to_string(),
                poster: a.get("poster").unwrap_or("").to_string(),
                date: a.get("date").and_then(parse_int).unwrap_or(0),
                groups: Vec::new(),
                segments: Vec::new(),
            };
            seq = 0;
            if self_closing {
                files.push(f);
                cur = None;
            } else {
                // Ein neues <file> ohne </file> davor verwirft die alte Datei wie in TS (cur wird ersetzt).
                cur = Some(f);
            }
        } else if let Some(cap) = cap_of_name
            && !self_closing
        {
            capturing = Some(cap);
            text_buf.clear();
            cap_attrs = if cap == Cap::Group { Attrs(Vec::new()) } else { parse_attrs(attr_src) };
        }
    }

    if !saw_root {
        return Err(invalid("Ungültiges NZB: Wurzelelement <nzb> fehlt – das ist keine NZB-Datei"));
    }
    if let Some(f) = cur.take() {
        files.push(f); // abgeschnittene Datei am Ende tolerieren
    }

    let mut result = Vec::with_capacity(files.len());
    for mut f in files {
        f.segments = finish_segments(std::mem::take(&mut f.segments));
        if !f.segments.is_empty() {
            result.push(f);
        }
    }
    if result.is_empty() {
        return Err(invalid("Ungültiges NZB: keine Dateien mit Segmenten gefunden"));
    }
    Ok(NzbDocument { meta, files: result })
}

fn esc(s: &str, out: &mut String) {
    for c in s.chars() {
        match c {
            '\u{0}'..='\u{8}' | '\u{b}' | '\u{c}' | '\u{e}'..='\u{1f}' => {} // in XML 1.0 nicht erlaubt
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            c => out.push(c),
        }
    }
}

/// Schreibt ein NZB-Dokument als XML (NZB 1.1, UTF-8, `\n`-Zeilenenden).
pub fn serialize_nzb(doc: &NzbDocument) -> String {
    use std::fmt::Write as _;
    let mut out = String::with_capacity(256 + doc.files.iter().map(|f| 200 + f.segments.len() * 96).sum::<usize>());
    out.push_str("<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n");
    out.push_str("<!DOCTYPE nzb PUBLIC \"-//newzBin//DTD NZB 1.1//EN\" \"http://www.newzbin.com/DTD/nzb/nzb-1.1.dtd\">\n");
    out.push_str("<nzb xmlns=\"http://www.newzbin.com/DTD/2003/nzb\">\n");
    if !doc.meta.is_empty() {
        out.push_str(" <head>\n");
        for (k, vs) in &doc.meta {
            for v in vs {
                out.push_str("  <meta type=\"");
                esc(k, &mut out);
                out.push_str("\">");
                esc(v, &mut out);
                out.push_str("</meta>\n");
            }
        }
        out.push_str(" </head>\n");
    }
    for f in &doc.files {
        out.push_str(" <file poster=\"");
        esc(&f.poster, &mut out);
        let _ = write!(out, "\" date=\"{}\" subject=\"", f.date);
        esc(&f.subject, &mut out);
        out.push_str("\">\n  <groups>\n");
        for g in &f.groups {
            out.push_str("   <group>");
            esc(g, &mut out);
            out.push_str("</group>\n");
        }
        out.push_str("  </groups>\n  <segments>\n");
        for s in &f.segments {
            let _ = write!(out, "   <segment bytes=\"{}\" number=\"{}\">", s.bytes, s.number);
            esc(&s.message_id, &mut out);
            out.push_str("</segment>\n");
        }
        out.push_str("  </segments>\n </file>\n");
    }
    out.push_str("</nzb>\n");
    out
}

/// JS-`\s` als Regex-Klasseninhalt.
const JS_S: &str = r"\t\n\x0B\x0C\r \x{A0}\x{1680}\x{2000}-\x{200A}\x{2028}\x{2029}\x{202F}\x{205F}\x{3000}\x{FEFF}";

static YENC_NAME_RE: LazyLock<Regex> = LazyLock::new(|| {
    let pat = format!(
        r#"(?:^|[{s}\]\-])([^{s}"\\/]+\.[A-Za-z0-9]{{1,8}})[{s}]+(?:-[{s}]*)?(?:\[[0-9]+/[0-9]+\][{s}]*)?(?i:yenc)(?-u:\b)"#,
        s = JS_S
    );
    Regex::new(&pat).expect("statischer Regex")
});

/// Dateiname aus dem Subject: zuerst der Text in Anführungszeichen, sonst `name.ext yEnc`.
pub fn filename_from_subject(subject: &str) -> Option<String> {
    if subject.is_empty() {
        return None;
    }
    // /"([^"]+)"/
    let b = subject.as_bytes();
    let mut p = 0;
    while let Some(k) = memchr(b'"', &b[p..]) {
        let open = p + k;
        match memchr(b'"', &b[open + 1..]) {
            None => break,
            Some(0) => p = open + 1,
            Some(len) => {
                let n = js_trim(&subject[open + 1..open + 1 + len]);
                if !n.is_empty() {
                    return Some(n.to_string());
                }
                break;
            }
        }
    }
    YENC_NAME_RE.captures(subject).and_then(|c| c.get(1)).map(|m| m.as_str().to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn entities() {
        assert_eq!(decode_entities("a&amp;b&#65;&#x42;&#xZZ;&foo;&#1114112;&#x1F600;&"), "a&bAB&#xZZ;&foo;&#1114112;\u{1F600}&");
        assert_eq!(decode_entities("&#xD800;"), "&#xD800;");
        assert_eq!(decode_entities("&#0;"), "\u{0}");
    }

    #[test]
    fn attrs_backtracking_und_duplikate() {
        let a = parse_attrs(r#" n:Subject="s" x = 'y' subject="t" kaputt="offen"#);
        assert_eq!(a.get("subject"), Some("t"));
        assert_eq!(a.get("x"), Some("y"));
        assert_eq!(a.get("kaputt"), None);
    }

    #[test]
    fn tag_mit_anfuehrungszeichen_im_namen() {
        // Regex-Backtracking: Name wird bis vor das Anführungszeichen gekürzt.
        let (tok, end) = match_at(r#"<a"b x="y>"#, 0).expect("Treffer");
        match tok {
            Token::Tag { name, attrs, end: e } => {
                assert!(!e);
                assert_eq!(name, "a");
                assert_eq!(attrs, r#""b x="y"#);
            }
            _ => panic!("kein Tag"),
        }
        assert_eq!(end, 10);
    }

    #[test]
    fn doctype_mit_internem_subset() {
        let xml = "<!DOCTYPE nzb [<!ENTITY x \"y>\">]><nzb><file subject=\"s\"><segments><segment number=\"1\">a@b</segment></segments></file></nzb>";
        let d = parse_nzb(xml).expect("ok");
        assert_eq!(d.files[0].segments[0].message_id, "a@b");
    }
}
