//! Vollständigkeit einer NZB anhand der Zählungen in den Betreffzeilen.
use crate::subject::parse_subject;
use nb_core::NzbDocument;

/// So viele Dateien dürfen höchstens fehlen (Standard von NZB Monkey Go).
const MAX_MISSING_FILES: usize = 1;
/// So viel Prozent der Segmente dürfen höchstens fehlen (Standard von NZB Monkey Go).
const MAX_MISSING_SEGMENTS_PERCENT: f64 = 1.0;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Completeness {
    pub files: usize,
    pub files_total: usize,
    pub segments: usize,
    pub segments_total: usize,
    pub bytes: u64,
}

impl Completeness {
    pub fn files_missing(&self) -> usize {
        self.files_total.saturating_sub(self.files)
    }
    pub fn segments_missing_percent(&self) -> f64 {
        if self.segments_total == 0 {
            return 100.0;
        }
        self.segments_total.saturating_sub(self.segments) as f64 / self.segments_total as f64 * 100.0
    }
    pub fn complete(&self) -> bool {
        self.files > 0 && self.files_missing() == 0 && self.segments >= self.segments_total
    }
    /// Gut genug zum Laden; den Rest kann par2 ausgleichen.
    pub fn usable(&self) -> bool {
        self.files > 0 && self.files_missing() <= MAX_MISSING_FILES && self.segments_missing_percent() <= MAX_MISSING_SEGMENTS_PERCENT
    }
    /// z. B. „12 von 12 Dateien, 100 % der Segmente“
    pub fn describe(&self) -> String {
        let have = 100.0 - self.segments_missing_percent();
        // nie auf 100 % aufrunden, wenn etwas fehlt
        let pct = if self.segments >= self.segments_total { "100".to_string() } else { format!("{:.1}", (have * 10.0).floor() / 10.0).replace('.', ",") };
        format!("{} von {} Dateien, {pct} % der Segmente", self.files, self.files_total)
    }
}

/// Zählt vorhandene und laut Betreff erwartete Dateien und Segmente.
pub fn assess(doc: &NzbDocument) -> Completeness {
    let mut c = Completeness { files: doc.files.len(), files_total: 0, segments: 0, segments_total: 0, bytes: 0 };
    for f in &doc.files {
        let s = parse_subject(&f.subject);
        c.files_total = c.files_total.max(s.total_files as usize);
        let highest = f.segments.iter().map(|x| x.number as usize).max().unwrap_or(0);
        c.segments += f.segments.len();
        c.segments_total += (s.total_segments as usize).max(highest).max(f.segments.len());
        c.bytes += f.segments.iter().map(|x| x.bytes).sum::<u64>();
    }
    c.files_total = c.files_total.max(c.files);
    c
}

#[cfg(test)]
mod tests {
    use super::*;
    use nb_core::{NzbFile, NzbSegment};

    fn file(subject: &str, segs: &[u32]) -> NzbFile {
        NzbFile {
            subject: subject.into(),
            poster: "p".into(),
            date: 1,
            groups: vec!["g".into()],
            segments: segs.iter().map(|n| NzbSegment { number: *n, bytes: 10, message_id: format!("{n}@x") }).collect(),
        }
    }

    #[test]
    fn counts_from_subjects() {
        let doc = NzbDocument { meta: vec![], files: vec![file("[1/3] \"a.rar\" yEnc (1/2)", &[1, 2]), file("[2/3] \"b.rar\" yEnc (1/4)", &[1, 2, 4])] };
        let c = assess(&doc);
        assert_eq!(c, Completeness { files: 2, files_total: 3, segments: 5, segments_total: 6, bytes: 50 });
        assert!(!c.complete() && !c.usable());
        assert_eq!(c.describe(), "2 von 3 Dateien, 83,3 % der Segmente");
    }

    #[test]
    fn limits() {
        let c = |f, ft, s, st| Completeness { files: f, files_total: ft, segments: s, segments_total: st, bytes: 1 };
        assert!(c(10, 10, 1000, 1000).complete());
        assert!(c(9, 10, 990, 1000).usable() && !c(9, 10, 990, 1000).complete());
        assert!(!c(8, 10, 1000, 1000).usable());
        assert!(!c(10, 10, 989, 1000).usable());
        assert!(!c(0, 0, 0, 0).usable() && !c(0, 0, 0, 0).complete());
        assert_eq!(c(1, 1, 9999, 10000).describe(), "1 von 1 Dateien, 99,9 % der Segmente");
    }
}
