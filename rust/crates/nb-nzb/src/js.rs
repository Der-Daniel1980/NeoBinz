//! Kleine Nachbildungen von JavaScript-Semantik (`\s`, `trim`, `parseInt`), damit sich die
//! Rust-Ausgabe bei Grenzfällen wie die TypeScript-Ausgabe verhält.

/// Entspricht der JS-Regex-Klasse `\s` (WhiteSpace + LineTerminator).
pub(crate) fn is_js_space(c: char) -> bool {
    matches!(
        c,
        '\t' | '\n'
            | '\u{b}'
            | '\u{c}'
            | '\r'
            | ' '
            | '\u{a0}'
            | '\u{1680}'
            | '\u{2000}'..='\u{200a}'
            | '\u{2028}'
            | '\u{2029}'
            | '\u{202f}'
            | '\u{205f}'
            | '\u{3000}'
            | '\u{feff}'
    )
}

/// `\s` für ein Byte, das als latin1 gelesen wird (`buf.toString('latin1')`).
#[inline]
pub(crate) fn is_latin1_space(b: u8) -> bool {
    matches!(b, b'\t' | b'\n' | 0x0b | 0x0c | b'\r' | b' ' | 0xa0)
}

/// JS `String.prototype.trim`.
pub(crate) fn js_trim(s: &str) -> &str {
    s.trim_matches(is_js_space)
}

/// JS `String.prototype.trimEnd`.
pub(crate) fn js_trim_end(s: &str) -> &str {
    s.trim_end_matches(is_js_space)
}

/// JS `parseInt(s, 10)`: führender Leerraum, Vorzeichen, Ziffern bis zum ersten anderen Zeichen.
/// `None` entspricht `NaN`. Sehr große Werte sättigen bei `i64`.
pub(crate) fn parse_int(s: &str) -> Option<i64> {
    parse_int_bytes(s.trim_start_matches(is_js_space).as_bytes())
}

/// Wie [`parse_int`], aber ohne führenden Leerraum (für yEnc-Felder, die nie Leerraum enthalten).
pub(crate) fn parse_int_bytes(b: &[u8]) -> Option<i64> {
    let mut i = 0;
    let mut neg = false;
    if let Some(&s) = b.first()
        && (s == b'+' || s == b'-')
    {
        neg = s == b'-';
        i = 1;
    }
    let start = i;
    let mut v: i64 = 0;
    while let Some(&d) = b.get(i) {
        if !d.is_ascii_digit() {
            break;
        }
        v = v.saturating_mul(10).saturating_add(i64::from(d - b'0'));
        i += 1;
    }
    if i == start {
        return None;
    }
    Some(if neg { -v } else { v })
}

/// JS `parseInt(s, 16) >>> 0`: Vorzeichen, optional `0x`, Hex-Ziffern; Ergebnis modulo 2^32.
pub(crate) fn parse_hex_u32(b: &[u8]) -> Option<u32> {
    let mut i = 0;
    let mut neg = false;
    if let Some(&s) = b.first()
        && (s == b'+' || s == b'-')
    {
        neg = s == b'-';
        i = 1;
    }
    if b.len() >= i + 2 && b[i] == b'0' && (b[i + 1] == b'x' || b[i + 1] == b'X') {
        i += 2;
    }
    let start = i;
    let mut v: u32 = 0;
    while let Some(&d) = b.get(i) {
        let n = match d {
            b'0'..=b'9' => d - b'0',
            b'a'..=b'f' => d - b'a' + 10,
            b'A'..=b'F' => d - b'A' + 10,
            _ => break,
        };
        v = v.wrapping_mul(16).wrapping_add(u32::from(n));
        i += 1;
    }
    if i == start {
        return None;
    }
    Some(if neg { v.wrapping_neg() } else { v })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_int_wie_js() {
        assert_eq!(parse_int(" 12abc"), Some(12));
        assert_eq!(parse_int("-3"), Some(-3));
        assert_eq!(parse_int("+5"), Some(5));
        assert_eq!(parse_int("1e5"), Some(1));
        assert_eq!(parse_int("abc"), None);
        assert_eq!(parse_int(""), None);
        assert_eq!(parse_int("-"), None);
        assert_eq!(parse_int("99999999999999999999999"), Some(i64::MAX));
    }

    #[test]
    fn parse_hex_wie_js() {
        assert_eq!(parse_hex_u32(b"deadbeef"), Some(0xdead_beef));
        assert_eq!(parse_hex_u32(b"0xFF"), Some(255));
        assert_eq!(parse_hex_u32(b"0x"), None);
        assert_eq!(parse_hex_u32(b"-1"), Some(0xffff_ffff));
        assert_eq!(parse_hex_u32(b"12zz"), Some(0x12));
        assert_eq!(parse_hex_u32(b"1ffffffff"), Some(0xffff_ffff));
        assert_eq!(parse_hex_u32(b""), None);
    }

    #[test]
    fn trim_wie_js() {
        assert_eq!(js_trim("\u{feff}\u{3000} a b\u{a0}\n"), "a b");
        assert_eq!(js_trim_end("x \t"), "x");
        assert!(!is_js_space('\u{85}'));
    }
}
