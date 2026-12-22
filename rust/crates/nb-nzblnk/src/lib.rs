//! `nzblnk:`-Links auflösen: Link auswerten, NZB auf Suchseiten finden oder direkt auf dem
//! Usenet-Server zusammensuchen, die vollständigste NZB auswählen.
//!
//! Nach Rust übertragen aus NZB Monkey Go (github.com/Tensai75/nzb-monkey-go) samt den Bibliotheken
//! nntpDirectSearch, nzbparser und subjectparser – alle MIT-Lizenz, © Tensai75.
//! Lizenztext: licenses/nzb-monkey-go.txt im Paket (im Repo: rust/licenses/nzb-monkey-go.txt).

mod check;
mod direct;
mod html;
mod link;
mod sites;
mod subject;

use std::sync::Arc;

pub use check::{Completeness, assess};
pub use direct::{DirectOptions, DirectServer, direct_search};
pub use link::{LinkDate, NzbLink, parse_link};
pub use sites::{SITES, Site, search_site};
pub use subject::{Subject, parse_subject};

use nb_core::NzbDocument;

/// Fehler einer Suche, als lesbarer deutscher Text.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
#[error("{0}")]
pub struct SearchError(pub String);

impl SearchError {
    pub(crate) fn new(msg: impl Into<String>) -> Self {
        Self(msg.into())
    }
}

/// Fortschritt der Suche für Oberfläche und Protokoll.
#[derive(Debug, Clone, PartialEq)]
pub enum Progress {
    /// Was gerade passiert
    Step(String),
    /// Fortschritt der Direktsuche in Prozent
    Percent(f64),
    /// Eine Quelle ist fertig (Name, Ergebnis als Text, brauchbare NZB gefunden)
    Source { name: String, text: String, ok: bool },
}

pub type OnProgress = Arc<dyn Fn(Progress) + Send + Sync>;

/// Eine gefundene NZB.
#[derive(Debug, Clone)]
pub struct Found {
    /// Name der Quelle
    pub source: String,
    pub doc: NzbDocument,
    pub check: Completeness,
}

/// Zugang zum Usenet-Server für die Dauer einer Direktsuche.
pub struct DirectPermit {
    pub server: DirectServer,
    /// wird nach der Suche freigegeben (z. B. ausgeliehene Verbindungen)
    pub hold: Box<dyn std::any::Any + Send>,
}

pub type DirectFuture<'a> = std::pin::Pin<Box<dyn Future<Output = DirectPermit> + Send + 'a>>;

/// Liefert den Server erst, wenn die Direktsuche wirklich nötig ist, und wartet, bis er frei ist.
pub trait DirectSource: Send + Sync {
    fn acquire(&self) -> DirectFuture<'_>;
}

/// Was durchsucht wird.
#[derive(Clone, Default)]
pub struct SearchPlan {
    /// Suchseiten in dieser Reihenfolge
    pub sites: Vec<Site>,
    /// Direktsuche auf diesem Usenet-Server, wenn die Suchseiten nichts Brauchbares liefern
    pub direct: Option<Arc<dyn DirectSource>>,
    /// Hinweis, warum es keine Direktsuche gibt (z. B. kein Server eingerichtet)
    pub direct_note: Option<String>,
}

/// Wählt unter den brauchbaren Ergebnissen das vollständigste: wenigste fehlende Dateien, dann kleinster
/// Anteil fehlender Segmente, dann die größte NZB (gegen kleine Nebenposts mit gleichem Betreff).
fn best(mut list: Vec<Found>) -> Option<Found> {
    list.sort_by(|a, b| {
        a.check
            .files_missing()
            .cmp(&b.check.files_missing())
            .then(a.check.segments_missing_percent().total_cmp(&b.check.segments_missing_percent()))
            .then(b.check.bytes.cmp(&a.check.bytes))
    });
    list.into_iter().next()
}

/// Sucht die NZB zu einem Link. Eine vollständige NZB wird sofort genommen; sonst gewinnt die beste
/// aller Quellen, die höchstens eine fehlende Datei und 1 % fehlende Segmente hat.
pub async fn find_nzb(link: &NzbLink, plan: &SearchPlan, http: &reqwest::Client, on: &OnProgress) -> Result<Found, SearchError> {
    let mut usable: Vec<Found> = vec![];
    let mut incomplete: Option<Found> = None;
    let mut problems: Vec<String> = vec![];
    let mut take = |name: &str, docs: Vec<NzbDocument>, usable: &mut Vec<Found>| {
        let found: Vec<Found> = docs.into_iter().map(|doc| Found { source: name.to_string(), check: assess(&doc), doc }).collect();
        let (good, bad): (Vec<_>, Vec<_>) = found.into_iter().partition(|f| f.check.usable());
        let shown = best(good.clone()).or_else(|| best(bad.clone()));
        if let Some(f) = &shown {
            let text = if f.check.usable() { f.check.describe() } else { format!("{} – zu unvollständig", f.check.describe()) };
            on(Progress::Source { name: name.to_string(), text, ok: f.check.usable() });
        }
        usable.extend(good);
        incomplete = best(incomplete.take().into_iter().chain(bad).collect());
    };
    for site in &plan.sites {
        on(Progress::Step(format!("Suche auf {} …", site.name)));
        match search_site(http, site, &link.header).await {
            Ok(Some(doc)) => take(&site.name, vec![doc], &mut usable),
            Ok(None) => on(Progress::Source { name: site.name.clone(), text: "nichts gefunden".into(), ok: false }),
            Err(e) => {
                problems.push(format!("{}: {e}", site.name));
                on(Progress::Source { name: site.name.clone(), text: e.to_string(), ok: false });
            }
        }
        if usable.iter().any(|f| f.check.complete()) {
            break;
        }
    }
    if usable.is_empty() {
        let name = "Direktsuche";
        if let (Some(source), true) = (&plan.direct, link.searchable()) {
            on(Progress::Step("Warte auf den Usenet-Server …".into()));
            let permit = source.acquire().await;
            let r = direct_search(link, &permit.server, &DirectOptions::default(), on).await;
            drop(permit);
            match r {
                Ok(docs) if docs.is_empty() => on(Progress::Source { name: name.into(), text: "nichts gefunden".into(), ok: false }),
                Ok(docs) => take(name, docs, &mut usable),
                Err(e) => {
                    problems.push(format!("{name}: {e}"));
                    on(Progress::Source { name: name.into(), text: e.to_string(), ok: false });
                }
            }
        } else if let Some(n) = plan.direct.is_some().then(|| "nicht möglich, der Link nennt Gruppe oder Datum nicht".to_string()).or_else(|| plan.direct_note.clone()) {
            on(Progress::Source { name: name.into(), text: n, ok: false });
        }
    }
    if let Some(f) = best(usable) {
        return Ok(f);
    }
    let base = match incomplete {
        Some(f) => format!("Nur eine unvollständige NZB gefunden ({}: {})", f.source, f.check.describe()),
        None => "Keine NZB gefunden".to_string(),
    };
    Err(SearchError::new(if problems.is_empty() { base } else { format!("{base} – {}", problems.join("; ")) }))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn found(files: (usize, usize), segs: (usize, usize), bytes: u64) -> Found {
        Found {
            source: "x".into(),
            doc: NzbDocument::default(),
            check: Completeness { files: files.0, files_total: files.1, segments: segs.0, segments_total: segs.1, bytes },
        }
    }

    #[test]
    fn best_prefers_complete_then_bigger() {
        let b = best(vec![found((9, 10), (100, 100), 5), found((10, 10), (99, 100), 5), found((10, 10), (100, 100), 1), found((10, 10), (100, 100), 9)]).unwrap();
        assert_eq!((b.check.files, b.check.segments, b.check.bytes), (10, 100, 9));
        assert!(best(vec![]).is_none());
    }
}
