//! Kleine Helfer: sichere Dateinamen, IDs, Größenformat, Bandbreitenbegrenzung.
use std::time::{Duration, Instant};

const WIN_RESERVED: [&str; 4] = ["con", "prn", "aux", "nul"];

fn is_win_reserved(s: &str) -> bool {
    let stem = s.split('.').next().unwrap_or("").to_ascii_lowercase();
    if WIN_RESERVED.contains(&stem.as_str()) {
        return true;
    }
    let b = stem.as_bytes();
    b.len() == 4 && (stem.starts_with("com") || stem.starts_with("lpt")) && b[3].is_ascii_digit()
}

/// Macht aus einem nicht vertrauenswürdigen Namen einen sicheren einzelnen Dateinamen:
/// keine Pfadtrenner, kein "..", keine Steuerzeichen, keine reservierten Windows-Namen,
/// keine Punkte/Leerzeichen am Ende, höchstens 200 Zeichen.
pub fn sanitize_filename(input: &str, fallback: &str) -> String {
    let last = input.split(['\\', '/']).rfind(|p| !p.is_empty()).unwrap_or("");
    let replaced: String = last
        .chars()
        .map(|c| match c {
            '\u{0}'..='\u{1f}' | '\u{7f}' | '<' | '>' | ':' | '"' | '|' | '?' | '*' => '_',
            c => c,
        })
        .collect();
    let mut s = replaced.trim().trim_end_matches(['.', ' ']).to_string();
    if s.is_empty() || s == "." || s == ".." {
        s = fallback.to_string();
    }
    if is_win_reserved(&s) {
        s = format!("_{s}");
    }
    let chars: Vec<char> = s.chars().collect();
    if chars.len() > 200 {
        let dot = chars.iter().rposition(|&c| c == '.');
        let ext: String = match dot {
            Some(d) if d > 0 && chars.len() - d <= 12 => chars[d..].iter().collect(),
            _ => String::new(),
        };
        let keep = 200 - ext.chars().count();
        s = chars[..keep].iter().collect::<String>() + &ext;
    }
    s
}

/// Zufällige ID aus 12 Hex-Zeichen.
pub fn new_id() -> String {
    crate::config::random_hex(6)
}

pub fn format_bytes(n: f64) -> String {
    if !n.is_finite() || n < 0.0 {
        return "–".into();
    }
    let units = ["B", "KB", "MB", "GB", "TB"];
    let mut n = n;
    let mut i = 0;
    while n >= 1024.0 && i < units.len() - 1 {
        n /= 1024.0;
        i += 1;
    }
    if i == 0 { format!("{n:.0} {}", units[i]) } else { format!("{n:.1} {}", units[i]) }
}

/// Einfacher Token-Bucket für die Bandbreitenbegrenzung (Bytes/Sekunde). rate 0 = unbegrenzt.
pub struct TokenBucket {
    state: std::sync::Mutex<(f64, f64, Instant)>, // rate, tokens, last
}

impl TokenBucket {
    pub fn new(rate: u64) -> Self {
        Self { state: std::sync::Mutex::new((rate as f64, rate as f64, Instant::now())) }
    }
    pub fn set_rate(&self, rate: u64) {
        let mut s = self.state.lock().unwrap();
        s.0 = rate as f64;
        s.1 = s.1.min(s.0);
    }
    pub fn rate(&self) -> u64 {
        self.state.lock().unwrap().0 as u64
    }
    /// Wartet, bis n Bytes verbraucht werden dürfen.
    pub async fn take(&self, n: u64) {
        let n = n as f64;
        loop {
            let wait = {
                let mut s = self.state.lock().unwrap();
                let (rate, tokens, last) = *s;
                if rate <= 0.0 {
                    return;
                }
                let now = Instant::now();
                let t = (tokens + now.duration_since(last).as_secs_f64() * rate).min(rate);
                s.1 = t;
                s.2 = now;
                let want = n.min(rate);
                if t >= want {
                    s.1 -= n;
                    return;
                }
                ((want - t) / rate * 1000.0).ceil().max(10.0) as u64
            };
            tokio::time::sleep(Duration::from_millis(wait)).await;
        }
    }
}

pub fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sanitize() {
        assert_eq!(sanitize_filename("../../etc/passwd", "datei"), "passwd");
        assert_eq!(sanitize_filename("C:\\Windows\\x.exe", "datei"), "x.exe");
        assert_eq!(sanitize_filename("a<b>:c\"d|e?f*g\u{1}", "datei"), "a_b__c_d_e_f_g_");
        assert_eq!(sanitize_filename("name. . ", "datei"), "name");
        assert_eq!(sanitize_filename("..", "datei"), "datei");
        assert_eq!(sanitize_filename("", "x"), "x");
        assert_eq!(sanitize_filename("CON", "datei"), "_CON");
        assert_eq!(sanitize_filename("com1.txt", "datei"), "_com1.txt");
        assert_eq!(sanitize_filename("console.txt", "datei"), "console.txt");
        let long = "a".repeat(300) + ".mkv";
        let s = sanitize_filename(&long, "datei");
        assert_eq!(s.chars().count(), 200);
        assert!(s.ends_with(".mkv"));
    }

    #[test]
    fn bytes() {
        assert_eq!(format_bytes(0.0), "0 B");
        assert_eq!(format_bytes(1536.0), "1.5 KB");
        assert_eq!(format_bytes(-1.0), "–");
        assert_eq!(format_bytes(5.0 * 1024.0 * 1024.0 * 1024.0), "5.0 GB");
    }

    #[test]
    fn ids_are_hex() {
        let i = new_id();
        assert_eq!(i.len(), 12);
        assert!(i.bytes().all(|b| b.is_ascii_hexdigit()));
    }

    #[tokio::test]
    async fn bucket_limits() {
        let b = TokenBucket::new(0);
        b.take(1 << 30).await; // unbegrenzt: sofort
        let b = TokenBucket::new(100_000);
        let t0 = Instant::now();
        for _ in 0..3 {
            b.take(50_000).await;
        }
        assert!(t0.elapsed() >= Duration::from_millis(400));
    }
}

/// Absoluter Pfad mit aufgelöstem „.“ und „..“ (wie Node `path.resolve`), unter Windows klein geschrieben.
fn norm_path(p: &std::path::Path) -> std::path::PathBuf {
    let a = std::path::absolute(p).unwrap_or_else(|_| p.to_path_buf());
    let mut out = std::path::PathBuf::new();
    for c in a.components() {
        match c {
            std::path::Component::ParentDir => {
                out.pop();
            }
            std::path::Component::CurDir => {}
            other => out.push(other.as_os_str()),
        }
    }
    if cfg!(windows) { std::path::PathBuf::from(out.to_string_lossy().to_lowercase()) } else { out }
}

/// Liegt `child` in `parent` oder ist es derselbe Ordner?
pub fn is_within(child: &std::path::Path, parent: &std::path::Path) -> bool {
    norm_path(child).starts_with(norm_path(parent))
}

/// Liegt `child` echt unterhalb von `parent` (nicht derselbe Ordner)?
pub fn is_strictly_inside(child: &std::path::Path, parent: &std::path::Path) -> bool {
    let (c, p) = (norm_path(child), norm_path(parent));
    c != p && c.starts_with(&p)
}

#[cfg(test)]
mod path_tests {
    use super::*;
    #[test]
    fn within() {
        let base = std::env::temp_dir().join("nb-within");
        assert!(is_within(&base.join("a"), &base));
        assert!(is_within(&base, &base));
        assert!(!is_strictly_inside(&base, &base));
        assert!(is_strictly_inside(&base.join("a").join("b"), &base));
        assert!(!is_within(&base.join("..").join("x"), &base));
        assert!(!is_within(&base.with_file_name("nb-within2"), &base));
    }
}
