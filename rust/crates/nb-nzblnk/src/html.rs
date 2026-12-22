//! HTML-Entities in Titeln und Betreffzeilen dekodieren.

/// Dekodiert Zeichenreferenzen und die gängigen benannten Entities in einem Durchgang; Unbekanntes bleibt stehen.
pub fn unescape(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut rest = s;
    while let Some(i) = rest.find('&') {
        out.push_str(&rest[..i]);
        rest = &rest[i..];
        // „;“ innerhalb der nächsten Zeichen (alles bis dahin muss ASCII sein, also gültige Schnittstelle)
        let name = rest.as_bytes()[1..].iter().take(12).position(|b| *b == b';').map(|n| &rest.as_bytes()[1..=n]);
        match name.and_then(|n| std::str::from_utf8(n).ok()).and_then(|n| decode(n).map(|c| (c, n.len()))) {
            Some((c, n)) => {
                out.push(c);
                rest = &rest[n + 2..];
            }
            None => {
                out.push('&');
                rest = &rest[1..];
            }
        }
    }
    out.push_str(rest);
    out
}

fn decode(name: &str) -> Option<char> {
    if let Some(num) = name.strip_prefix('#') {
        let n = match num.strip_prefix(['x', 'X']) {
            Some(h) => u32::from_str_radix(h, 16).ok()?,
            None => num.parse().ok()?,
        };
        return char::from_u32(n).filter(|c| *c != '\0');
    }
    Some(match name {
        "amp" => '&',
        "lt" => '<',
        "gt" => '>',
        "quot" => '"',
        "apos" => '\'',
        "nbsp" => '\u{a0}',
        "auml" => 'ä',
        "ouml" => 'ö',
        "uuml" => 'ü',
        "Auml" => 'Ä',
        "Ouml" => 'Ö',
        "Uuml" => 'Ü',
        "szlig" => 'ß',
        "eacute" => 'é',
        "egrave" => 'è',
        "ndash" => '–',
        "mdash" => '—',
        "hellip" => '…',
        "rsquo" => '’',
        "lsquo" => '‘',
        "bdquo" => '„',
        "ldquo" => '“',
        "rdquo" => '”',
        _ => return None,
    })
}

#[cfg(test)]
mod tests {
    use super::unescape;

    #[test]
    fn entities() {
        assert_eq!(unescape("a &amp; b &quot;c&quot; &#39;d&#x27; f&uuml;r"), "a & b \"c\" 'd' für");
        assert_eq!(unescape("&amp;lt;"), "&lt;");
        assert_eq!(unescape("R&D &unbekannt; &; & ä&ü; &#0; &#xffffffff;"), "R&D &unbekannt; &; & ä&ü; &#0; &#xffffffff;");
        assert_eq!(unescape("&"), "&");
        assert_eq!(unescape("&äöüäöüäöüäö;"), "&äöüäöüäöüäö;");
    }
}
