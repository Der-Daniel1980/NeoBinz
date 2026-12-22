//! Betreffzeilen von Usenet-Artikeln zerlegen (nach github.com/Tensai75/subjectparser, MIT).
use regex::{Captures, Regex};
use std::sync::LazyLock;

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Subject {
    /// Text vor dem Dateinamen, sonst der Dateiname ohne Endung
    pub header: String,
    pub filename: String,
    /// X und Y aus [X/Y]
    pub file: u32,
    pub total_files: u32,
    /// X und Y aus (X/Y)
    pub segment: u32,
    pub total_segments: u32,
}

fn re(s: &str) -> Regex {
    Regex::new(s).expect("Regex")
}

/// Zahlenpaare [X/Y] (Dateien) und (X/Y) (Segmente), davor der übrige Text
static NUMBERS: LazyLock<Regex> = LazyLock::new(|| {
    re(r#"(?i)(?:(?P<remainder>.*?) *(?:(?P<files>(?:"?\[|[<\[]? *)(?P<file>\d+) */ *(?P<totalfiles>\d+) *(?:\]"?|[>\]])?)|(?P<segments>"?\((?P<segment>\d+) */ *(?P<totalsegments>\d+)\)"?))|.*$)"#)
});
/// Randfälle wie „Datei 3 von 10“
static X_OF_Y: LazyLock<Regex> = LazyLock::new(|| {
    re(r#"(?i)(?:(?P<remainder1>.*?) *(?P<files>(?:\[|[<\[]? *(?:file|datei)?) *(?P<file>\d+) *(?:of|von) *(?P<totalfiles>\d+) *(?:\]|[>\]])?)(?P<remainder2>.*$))"#)
});
/// Dateiname in Anführungszeichen
static QUOTED: LazyLock<Regex> = LazyLock::new(|| {
    re(r#"(?i)^(?P<header>.*?)?[- ]*"+(?P<filename>(?P<basefilename>.*?)(?:\.(?P<extension>(?:7z\.)?(?:vol\d+\+\d+\.par2?|part\d+\.[^ "\.]*|[^ "\.]*\.\d+|[^ "\.]*)))?)"+"#)
});
/// Dateiname mit Endung ohne Anführungszeichen
static UNQUOTED: LazyLock<Regex> = LazyLock::new(|| {
    re(r#"(?i)^(?P<filename>(?P<basefilename>.*?)\.(?P<extension>(?:vol\d+\+\d+\.par2?|part\d+\.[^ "\.]*|[^ "\.]*\.\d+|[^ "\.]*))(?:[" ]|$))"#)
});

fn txt<'a>(c: &'a Captures<'_>, name: &str) -> &'a str {
    c.name(name).map(|m| m.as_str()).unwrap_or("")
}
fn num(c: &Captures<'_>, name: &str) -> u32 {
    txt(c, name).parse().unwrap_or(0)
}
fn trim(s: &str) -> String {
    s.trim_matches([' ', '-']).to_string()
}

/// Zerlegt eine Betreffzeile. Fehlende Zählungen gelten als 1 von 1.
pub fn parse_subject(subject: &str) -> Subject {
    let subject = subject.trim();
    let mut r = Subject::default();
    let caps: Vec<Captures<'_>> = NUMBERS.captures_iter(subject).collect();
    // Von hinten: Das letzte Zahlenpaar ist normalerweise der Segmentzähler
    for c in caps.iter().rev() {
        let files = !txt(c, "files").is_empty();
        let segments = !txt(c, "segments").is_empty();
        if r.file == 0 && r.segment == 0 {
            if files {
                (r.file, r.total_files) = (num(c, "file"), num(c, "totalfiles"));
            } else if segments {
                (r.segment, r.total_segments) = (num(c, "segment"), num(c, "totalsegments"));
            }
        } else if r.total_files == 0 || r.total_segments == 0 {
            if files {
                if r.total_files != 0 {
                    // beide Paare in eckigen Klammern: das hintere war der Segmentzähler
                    (r.segment, r.total_segments) = (r.file, r.total_files);
                }
                if r.total_segments == 0 {
                    (r.segment, r.total_segments) = (num(c, "file"), num(c, "totalfiles"));
                } else {
                    (r.file, r.total_files) = (num(c, "file"), num(c, "totalfiles"));
                }
            } else if segments {
                if r.total_segments != 0 {
                    // beide Paare in runden Klammern: das vordere ist der Dateizähler
                    (r.file, r.total_files) = (num(c, "segment"), num(c, "totalsegments"));
                } else {
                    (r.segment, r.total_segments) = (num(c, "segment"), num(c, "totalsegments"));
                }
            }
        }
    }
    let mut rest = caps.iter().map(|c| txt(c, "remainder").trim()).filter(|s| !s.is_empty()).collect::<Vec<_>>().join(" ");
    if caps.iter().all(|c| txt(c, "files").is_empty() && txt(c, "segments").is_empty()) {
        // kein Zahlenpaar: der ganze Betreff wird weiter untersucht
        rest = subject.to_string();
    }
    if r.total_segments == 0 {
        (r.segment, r.total_segments) = (1, 1);
    }
    if r.total_files == 0 {
        let x = X_OF_Y.captures(&rest).filter(|c| !txt(c, "files").is_empty()).map(|c| {
            ((num(&c, "file"), num(&c, "totalfiles")), format!("{} {}", txt(&c, "remainder1").trim(), txt(&c, "remainder2").trim()).trim().to_string())
        });
        match x {
            Some((n, text)) => {
                (r.file, r.total_files) = n;
                rest = text;
            }
            None => (r.file, r.total_files) = (1, 1),
        }
    }
    let mut base = String::new();
    if let Some(c) = QUOTED.captures(&rest) {
        r.header = trim(txt(&c, "header"));
        r.filename = trim(txt(&c, "filename"));
        base = trim(txt(&c, "basefilename"));
    } else if let Some(c) = UNQUOTED.captures(&rest) {
        r.filename = trim(txt(&c, "filename"));
        base = trim(txt(&c, "basefilename"));
    } else if r.total_files == 1 {
        r.filename = trim(&rest);
        base = r.filename.clone();
    }
    if r.header.is_empty() {
        r.header = base;
    }
    r
}

#[cfg(test)]
mod tests {
    use super::*;

    fn p(s: &str) -> (String, String, [u32; 4]) {
        let x = parse_subject(s);
        (x.header, x.filename, [x.file, x.total_files, x.segment, x.total_segments])
    }

    #[test]
    fn common_forms() {
        assert_eq!(p("[03/12] - \"abc.part02.rar\" yEnc (4/50) 716800"), ("abc".into(), "abc.part02.rar".into(), [3, 12, 4, 50]));
        assert_eq!(p("Mein Header [1/9] - \"x.vol00+01.par2\" yEnc (1/2)"), ("Mein Header".into(), "x.vol00+01.par2".into(), [1, 9, 1, 2]));
        assert_eq!(p("Text (02/10) \"x.nfo\" yEnc (1/1)"), ("Text".into(), "x.nfo".into(), [2, 10, 1, 1]));
        assert_eq!(p("Text [02/10] \"x.nfo\" yEnc [3/7]"), ("Text".into(), "x.nfo".into(), [2, 10, 3, 7]));
        assert_eq!(p("\"nur.rar\" yEnc (2/3)"), ("nur".into(), "nur.rar".into(), [1, 1, 2, 3]));
    }

    #[test]
    fn edge_cases() {
        assert_eq!(p("abcdef0123456789"), ("abcdef0123456789".into(), "abcdef0123456789".into(), [1, 1, 1, 1]));
        assert_eq!(p("Header Datei 3 von 10 \"a.rar\" yEnc (1/5)").2, [3, 10, 1, 5]);
        assert_eq!(p("").2, [1, 1, 1, 1]);
        // zu große Zahlen zählen nicht (kein Absturz); das übrige Paar gilt dann als Segmentzähler
        assert_eq!(p("Größe „ü“ [1/2] \"ä.rar\" (1/99999999999)").2, [1, 1, 1, 2]);
    }
}
