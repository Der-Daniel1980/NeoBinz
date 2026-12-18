//! Tolerantes Lesen von Newznab-XML (RSS) mit quick-xml.
//! Entities werden wie in indexer.ts außerhalb von CDATA dekodiert, kaputte Zeichenreferenzen werden zu U+FFFD.
use quick_xml::events::{BytesStart, Event};
use quick_xml::Reader;

fn cp(n: Option<u64>) -> char {
    n.and_then(|n| u32::try_from(n).ok())
        .filter(|&n| n <= 0x10ffff)
        .and_then(char::from_u32)
        .unwrap_or('\u{fffd}')
}

/// Ersetzt `&#x…;` bzw. `&#…;` (ein Durchgang wie ein JS-`replace` mit /g).
fn replace_char_refs(s: &str, hex: bool) -> String {
    let prefix_len = if hex { 3 } else { 2 };
    let mut out = String::with_capacity(s.len());
    let mut rest = s;
    loop {
        // „&#x“/„&#X“ bzw. „&#“ (alles ASCII, also gültige Schnittstellen im Text)
        let found = rest.as_bytes().windows(prefix_len).position(|w| {
            w[0] == b'&' && w[1] == b'#' && (!hex || w[2] == b'x' || w[2] == b'X')
        });
        let Some(i) = found else {
            out.push_str(rest);
            return out;
        };
        let after = &rest[i + prefix_len..];
        let digits_len = after
            .bytes()
            .take_while(|b| if hex { b.is_ascii_hexdigit() } else { b.is_ascii_digit() })
            .count();
        if digits_len > 0 && after.as_bytes().get(digits_len) == Some(&b';') {
            let digits = &after[..digits_len];
            let n = u64::from_str_radix(digits, if hex { 16 } else { 10 }).ok();
            out.push_str(&rest[..i]);
            out.push(cp(n));
            rest = &after[digits_len + 1..];
        } else {
            out.push_str(&rest[..i + 1]);
            rest = &rest[i + 1..];
        }
    }
}

/// `decodeEntities` aus indexer.ts (gleiche Reihenfolge der Ersetzungen).
pub fn decode_entities(s: &str) -> String {
    if !s.contains('&') {
        return s.to_string();
    }
    let s = replace_char_refs(s, true);
    let s = replace_char_refs(&s, false);
    s.replace("&quot;", "\"")
        .replace("&apos;", "'")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&amp;", "&")
}

/// Sammelt Text eines Elements: Rohtext wird gesammelt und erst vor CDATA bzw. am Ende dekodiert.
#[derive(Default)]
struct TextBuf {
    out: String,
    pending: String,
}

impl TextBuf {
    fn raw(&mut self, s: &str) {
        self.pending.push_str(s);
    }
    fn cdata(&mut self, s: &str) {
        let p = std::mem::take(&mut self.pending);
        self.out.push_str(&decode_entities(&p));
        self.out.push_str(s);
    }
    fn finish(mut self) -> String {
        let p = std::mem::take(&mut self.pending);
        self.out.push_str(&decode_entities(&p));
        self.out.trim().to_string()
    }
}

/// Ein gelesenes Element mit Namen (klein) und dekodierten Attributen.
#[derive(Debug, Clone, Default)]
pub struct Elem {
    pub attrs: Vec<(String, String)>,
}

impl Elem {
    fn from(e: &BytesStart<'_>) -> Self {
        let mut attrs = Vec::new();
        for a in e.attributes().with_checks(false).flatten() {
            let k = String::from_utf8_lossy(a.key.as_ref()).to_ascii_lowercase();
            let v = decode_entities(&String::from_utf8_lossy(&a.value));
            attrs.push((k, v));
        }
        Self { attrs }
    }
    /// Erstes Attribut dieses Namens (ohne Rücksicht auf Groß/klein).
    pub fn attr(&self, name: &str) -> Option<&str> {
        let n = name.to_ascii_lowercase();
        self.attrs.iter().find(|(k, _)| *k == n).map(|(_, v)| v.as_str())
    }
}

/// Ein `<item>` mit den Textfeldern und Attributen, die parseNewznab braucht.
#[derive(Debug, Default)]
pub struct RawItem {
    /// erstes Vorkommen je Elementname (klein): title, link, guid, comments, pubdate, category, size
    pub tags: Vec<(String, String)>,
    /// newznab:/nntmux:/torznab:attr in Dokumentreihenfolge
    pub nz_attrs: Vec<Elem>,
    pub enclosure: Option<Elem>,
}

impl RawItem {
    pub fn tag(&self, name: &str) -> Option<&str> {
        self.tags.iter().find(|(k, _)| k == name).map(|(_, v)| v.as_str())
    }
}

/// Ergebnis eines Durchlaufs über ein Newznab-Dokument.
#[derive(Debug, Default)]
pub struct RawFeed {
    pub error: Option<Elem>,
    pub has_item: bool,
    pub response: Option<Elem>,
    pub items: Vec<RawItem>,
}

const TEXT_TAGS: [&str; 7] = ["title", "link", "guid", "comments", "pubdate", "category", "size"];

fn lower_name(e: &BytesStart<'_>) -> String {
    String::from_utf8_lossy(e.name().as_ref()).to_ascii_lowercase()
}

fn tolerant_reader(xml: &str) -> Reader<&[u8]> {
    let mut r = Reader::from_str(xml);
    let c = r.config_mut();
    c.allow_dangling_amp = true;
    c.allow_unmatched_ends = true;
    c.check_end_names = false;
    c.check_comments = false;
    c.expand_empty_elements = false;
    c.trim_text(false);
    r
}

/// Liest ein Newznab-RSS-Dokument. Bei kaputtem XML wird mit dem bis dahin Gelesenen weitergemacht.
pub fn read_feed(xml: &str) -> RawFeed {
    let mut r = tolerant_reader(xml);
    let mut feed = RawFeed::default();
    let mut item: Option<RawItem> = None;
    // offene Textfelder im aktuellen Item
    let mut active: Vec<(String, TextBuf)> = Vec::new();
    loop {
        let ev = match r.read_event() {
            Ok(Event::Eof) | Err(_) => break,
            Ok(ev) => ev,
        };
        match ev {
            Event::Start(ref e) | Event::Empty(ref e) => {
                let empty = matches!(ev, Event::Empty(_));
                let name = lower_name(e);
                if name == "error" && feed.error.is_none() {
                    feed.error = Some(Elem::from(e));
                }
                if name == "newznab:response" && feed.response.is_none() {
                    feed.response = Some(Elem::from(e));
                }
                if name == "item" {
                    feed.has_item = true;
                    if item.is_none() && !empty {
                        item = Some(RawItem::default());
                        active.clear();
                    }
                    continue;
                }
                let Some(it) = item.as_mut() else { continue };
                match name.as_str() {
                    "newznab:attr" | "nntmux:attr" | "torznab:attr" => it.nz_attrs.push(Elem::from(e)),
                    "enclosure" if it.enclosure.is_none() => it.enclosure = Some(Elem::from(e)),
                    n if !empty
                        && TEXT_TAGS.contains(&n)
                        && it.tag(n).is_none()
                        && !active.iter().any(|(k, _)| k == n) =>
                    {
                        active.push((name.clone(), TextBuf::default()));
                    }
                    _ => {}
                }
            }
            Event::End(ref e) => {
                let name = String::from_utf8_lossy(e.name().as_ref()).to_ascii_lowercase();
                if name == "item" {
                    if let Some(it) = item.take() {
                        feed.items.push(it);
                    }
                    active.clear();
                    continue;
                }
                if let (Some(it), Some(pos)) = (item.as_mut(), active.iter().position(|(k, _)| *k == name)) {
                    let (k, buf) = active.remove(pos);
                    it.tags.push((k, buf.finish()));
                }
            }
            Event::Text(ref t) => {
                let s = String::from_utf8_lossy(t.as_ref());
                for (_, b) in active.iter_mut() {
                    b.raw(&s);
                }
            }
            Event::GeneralRef(ref g) => {
                let s = format!("&{};", String::from_utf8_lossy(g.as_ref()));
                for (_, b) in active.iter_mut() {
                    b.raw(&s);
                }
            }
            Event::CData(ref c) => {
                let s = String::from_utf8_lossy(c.as_ref());
                for (_, b) in active.iter_mut() {
                    b.cdata(&s);
                }
            }
            _ => {}
        }
    }
    feed
}

/// Eine `<category>` aus der Caps-Antwort mit ihren `<subcat>`-Elementen.
#[derive(Debug, Default)]
pub struct RawCategory {
    pub elem: Elem,
    pub subcats: Vec<Elem>,
}

/// Liest die Kategorien einer Newznab-Caps-Antwort.
pub fn read_caps(xml: &str) -> Vec<RawCategory> {
    let mut r = tolerant_reader(xml);
    let mut out = Vec::new();
    let mut cur: Option<RawCategory> = None;
    loop {
        let ev = match r.read_event() {
            Ok(Event::Eof) | Err(_) => break,
            Ok(ev) => ev,
        };
        match ev {
            Event::Start(ref e) | Event::Empty(ref e) => {
                let empty = matches!(ev, Event::Empty(_));
                let name = lower_name(e);
                if name == "category" {
                    if cur.is_some() {
                        // verschachtelt: wie der Regex in indexer.ts nur als Inhalt behandeln
                        continue;
                    }
                    let c = RawCategory { elem: Elem::from(e), subcats: vec![] };
                    if empty {
                        out.push(c);
                    } else {
                        cur = Some(c);
                    }
                } else if name == "subcat"
                    && let Some(c) = cur.as_mut()
                {
                    c.subcats.push(Elem::from(e));
                }
            }
            Event::End(ref e) if e.name().as_ref().eq_ignore_ascii_case(b"category") => {
                if let Some(c) = cur.take() {
                    out.push(c);
                }
            }
            _ => {}
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn entities() {
        assert_eq!(decode_entities("a &amp; b &lt;c&gt; &quot;&apos;"), "a & b <c> \"'");
        assert_eq!(decode_entities("&#x110000; &#99999999; &#65;&#x42;"), "\u{fffd} \u{fffd} AB");
        assert_eq!(decode_entities("&#38;lt;"), "<");
        assert_eq!(decode_entities("& lose &x"), "& lose &x");
    }

    #[test]
    fn feed_reads_cdata_raw() {
        let f = read_feed("<rss><item><title><![CDATA[A &amp; B]]></title><guid>2</guid></item></rss>");
        assert_eq!(f.items.len(), 1);
        assert_eq!(f.items[0].tag("title"), Some("A &amp; B"));
    }

    #[test]
    fn feed_tolerates_raw_ampersand() {
        let f = read_feed("<rss><item><title>x</title><link>http://a/b?x=1&y=2</link></item></rss>");
        assert_eq!(f.items[0].tag("link"), Some("http://a/b?x=1&y=2"));
    }
}
