//! Direktsuche: Artikel-Übersichten (XOVER) einer Gruppe rund um das Upload-Datum lesen, passende
//! Betreffzeilen sammeln und daraus NZBs bauen (nach github.com/Tensai75/nntpDirectSearch, MIT).
use crate::html::unescape;
use crate::link::{LinkDate, NzbLink};
use crate::subject::parse_subject;
use crate::{OnProgress, Progress, SearchError};
use nb_core::{NzbDocument, NzbFile, NzbSegment};
use nb_nntp::{Error as NntpErr, NntpConnection, NntpOptions};
use regex::bytes::{Regex, RegexBuilder};
use std::collections::{HashMap, VecDeque};
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

const HOUR: i64 = 3600;

/// Der Usenet-Server für die Suche.
#[derive(Clone)]
pub struct DirectServer {
    pub opts: NntpOptions,
    /// gleichzeitige Verbindungen
    pub connections: usize,
}

/// Stellschrauben (Standardwerte von NZB Monkey Go).
#[derive(Debug, Clone)]
pub struct DirectOptions {
    /// Stunden vor und nach dem Datum
    pub hours: i64,
    /// Artikel je Abfrage
    pub step: u64,
    /// Artikel je Stichprobe beim Suchen des Zeitraums
    pub probe: u64,
    /// Versuche je Abfrage ohne Fortschritt
    pub retries: u32,
    /// Pause vor einem neuen Verbindungsversuch
    pub retry_delay: Duration,
}

impl Default for DirectOptions {
    fn default() -> Self {
        Self { hours: 12, step: 20_000, probe: 500, retries: 3, retry_delay: Duration::from_secs(2) }
    }
}

/// Felder einer Übersichtszeile: Nummer, Betreff, Absender, Datum, Message-ID, Verweise, Bytes, Zeilen.
struct Overview<'a> {
    subject: &'a [u8],
    from: &'a [u8],
    date: &'a [u8],
    message_id: &'a [u8],
    bytes: u64,
}

fn article_number(line: &[u8]) -> Option<u64> {
    let end = line.iter().position(|b| *b == b'\t').unwrap_or(line.len());
    std::str::from_utf8(&line[..end]).ok()?.trim().parse().ok()
}

fn parse_overview(line: &[u8]) -> Option<Overview<'_>> {
    let mut f = line.split(|b| *b == b'\t').skip(1);
    let (subject, from, date, message_id) = (f.next()?, f.next()?, f.next()?, f.next()?);
    let bytes = f.nth(1).and_then(|b| std::str::from_utf8(b).ok()).and_then(|s| s.trim().parse().ok()).unwrap_or(0);
    Some(Overview { subject, from, date, message_id, bytes })
}

/// Datum einer Kopfzeile (RFC 5322, auch ohne Wochentag und mit Zusätzen wie „(UTC)“) → Unix-Sekunden.
fn parse_date(raw: &[u8]) -> Option<i64> {
    let s = String::from_utf8_lossy(raw);
    let s = s.split('(').next().unwrap_or("").trim();
    if let Ok(d) = chrono::DateTime::parse_from_rfc2822(s) {
        return Some(d.timestamp());
    }
    // falscher oder ungewöhnlicher Wochentag: nur den Teil nach dem Komma auswerten
    let s = s.split_once(',').map(|(_, r)| r.trim()).unwrap_or(s);
    if let Ok(d) = chrono::DateTime::parse_from_rfc2822(s) {
        return Some(d.timestamp());
    }
    // ohne Zeitzone oder mit unbekanntem Kürzel: als UTC lesen
    let core = s.split_whitespace().take(4).collect::<Vec<_>>().join(" ");
    chrono::NaiveDateTime::parse_from_str(&core, "%d %b %Y %H:%M:%S").ok().map(|d| d.and_utc().timestamp())
}

fn text(raw: &[u8]) -> String {
    match std::str::from_utf8(raw) {
        Ok(s) => s.to_string(),
        // ältere Artikel: Latin-1
        Err(_) => raw.iter().map(|b| *b as char).collect(),
    }
}

/// Dateiname, Dateinummer, Segmentzahl
type FileKey = (String, u32, u32);
/// Betreffkopf, Absender, Dateizahl
type PostKey = (String, String, u32);

/// Gesammelte Dateien, nach Post (Betreffkopf, Absender, Dateizahl) gruppiert.
#[derive(Default)]
struct Collector {
    posts: HashMap<PostKey, HashMap<FileKey, NzbFile>>,
}

impl Collector {
    fn add(&mut self, group: &str, needle: &Regex, line: &[u8]) {
        let Some(o) = parse_overview(line) else { return };
        let subject = unescape(&text(o.subject));
        if !needle.is_match(subject.as_bytes()) {
            return;
        }
        let id = text(o.message_id);
        let id = id.trim().trim_matches(['<', '>']);
        if id.is_empty() {
            return;
        }
        let s = parse_subject(&subject);
        let poster = text(o.from);
        let f = self
            .posts
            // Groß-/Kleinschreibung nicht unterscheiden: sonst zerfällt ein Post mit „Name.rar“ und „name.par2“
            .entry((s.header.to_lowercase(), poster.clone(), s.total_files))
            .or_default()
            .entry((s.filename, s.file, s.total_segments))
            .or_insert_with(|| NzbFile { subject: subject.clone(), poster, date: 0, groups: vec![group.to_string()], segments: vec![] });
        if s.segment == 1 {
            f.subject = subject;
        }
        f.date = f.date.max(parse_date(o.date).unwrap_or(0));
        f.segments.push(NzbSegment { number: s.segment, bytes: o.bytes, message_id: id.to_string() });
    }

    fn finish(self) -> Vec<NzbDocument> {
        self.posts
            .into_values()
            .map(|files| {
                let mut files: Vec<(u32, NzbFile)> = files.into_iter().map(|((_, n, _), f)| (n, f)).collect();
                files.sort_by(|a, b| a.0.cmp(&b.0).then_with(|| a.1.subject.cmp(&b.1.subject)));
                for (_, f) in &mut files {
                    f.segments.sort_by_key(|s| s.number);
                    f.segments.dedup_by_key(|s| s.number);
                }
                NzbDocument { meta: vec![], files: files.into_iter().map(|(_, f)| f).collect() }
            })
            .collect()
    }
}

fn median(mut v: Vec<i64>) -> Option<i64> {
    v.sort_unstable();
    match v.len() {
        0 => None,
        n if n % 2 == 1 => Some(v[n / 2]),
        n => Some(v[n / 2 - 1] + (v[n / 2] - v[n / 2 - 1]) / 2),
    }
}

/// Verbindung, die sich bei Bedarf neu aufbaut und die Gruppe wieder auswählt.
struct GroupConn<'a> {
    opts: &'a NntpOptions,
    group: &'a str,
    conn: Option<NntpConnection>,
}

impl<'a> GroupConn<'a> {
    fn new(opts: &'a NntpOptions, group: &'a str) -> Self {
        Self { opts, group, conn: None }
    }

    /// Verbindet (falls nötig) und liefert Verbindung und Artikelbereich der frisch gewählten Gruppe.
    async fn ready(&mut self) -> Result<(&NntpConnection, Option<nb_nntp::GroupInfo>), NntpErr> {
        let mut info = None;
        if self.conn.as_ref().is_none_or(|c| !c.connected()) {
            self.conn = None;
            let c = NntpConnection::open(self.opts.clone()).await?;
            info = Some(c.group(self.group).await?);
            self.conn = Some(c);
        }
        match &self.conn {
            Some(c) => Ok((c, info)),
            None => unreachable!("Verbindung steht"),
        }
    }

    async fn quit(self) {
        if let Some(c) = self.conn {
            let _ = tokio::time::timeout(Duration::from_secs(2), c.quit()).await;
        }
    }
}

/// Datum (Median) der Artikel in einem Bereich; `None` = keine Artikel.
async fn probe(gc: &mut GroupConn<'_>, from: u64, to: u64, o: &DirectOptions) -> Result<Option<i64>, NntpErr> {
    let mut attempt = 0;
    loop {
        attempt += 1;
        let mut dates = vec![];
        let r = match gc.ready().await {
            Ok((c, _)) => c.overview(from, to, |l| dates.extend(parse_overview(l).and_then(|x| parse_date(x.date)))).await,
            Err(e) => Err(e),
        };
        match r {
            Ok(()) => return Ok(median(dates)),
            Err(e) if attempt >= o.retries => return Err(e),
            Err(_) => tokio::time::sleep(o.retry_delay).await,
        }
    }
}

/// Binäre Suche nach der Artikelnummer zu einem Zeitpunkt. Das Ergebnis liegt für den Anfang eher zu früh,
/// für das Ende eher zu spät (höchstens etwa eine Stichprobe).
async fn boundary(gc: &mut GroupConn<'_>, first: u64, last: u64, target: i64, start: bool, o: &DirectOptions) -> Result<u64, NntpErr> {
    let (mut lo, mut hi) = (first, last);
    let mut up = start;
    while hi.saturating_sub(lo) > o.probe {
        let mid = lo + (hi - lo) / 2;
        let (a, b) = (mid.saturating_sub(o.probe / 2).max(lo), (mid + o.probe / 2).min(hi));
        match probe(gc, a, b, o).await? {
            Some(d) => {
                up = if start { d < target } else { d <= target };
                if up { lo = mid } else { hi = mid }
            }
            // Lücke (gelöschte Artikel): in der bisherigen Richtung weiter
            None if up => lo = b.max(lo + 1),
            None => hi = a.min(hi - 1),
        }
    }
    Ok(if start { lo } else { hi })
}

struct Work {
    from: u64,
    to: u64,
    /// Versuche ohne Fortschritt
    tries: u32,
}

struct Shared<'a> {
    queue: Mutex<VecDeque<Work>>,
    /// Bereiche in Arbeit (ein Fehler legt den Rest wieder in die Warteschlange)
    busy: AtomicUsize,
    /// noch laufende Arbeiter
    workers: AtomicUsize,
    failed: AtomicBool,
    error: Mutex<Option<String>>,
    done: AtomicU64,
    total: u64,
    found: Mutex<Collector>,
    needle: Regex,
    on: &'a OnProgress,
    last_pct: AtomicU64,
}

impl Shared<'_> {
    fn advance(&self, n: u64) {
        let done = self.done.fetch_add(n, Ordering::Relaxed) + n;
        // auf 0,5 % genau melden
        let step = (done.min(self.total) * 200).checked_div(self.total).unwrap_or(200);
        if self.last_pct.fetch_max(step, Ordering::Relaxed) < step {
            (self.on)(Progress::Percent(step as f64 / 2.0));
        }
    }
    fn fail(&self, msg: String) {
        self.error.lock().unwrap().get_or_insert(msg);
        self.failed.store(true, Ordering::SeqCst);
    }
}

async fn scan_range(gc: &mut GroupConn<'_>, sh: &Shared<'_>, w: &mut Work) -> Result<(), NntpErr> {
    let group = gc.group;
    let (c, _) = gc.ready().await?;
    // Nächster noch nicht gelesener Artikel: bei einem Abbruch geht es dort weiter
    let mut next = w.from;
    let r = c
        .overview(w.from, w.to, |line| {
            if let Some(n) = article_number(line)
                && n >= next
                && n <= w.to
            {
                sh.advance(n + 1 - next);
                next = n + 1;
            }
            // erst die Rohzeile prüfen; Entities kommen in Betreffzeilen selten vor
            if sh.needle.is_match(line) || (line.contains(&b'&') && sh.needle.is_match(unescape(&text(line)).as_bytes())) {
                sh.found.lock().unwrap().add(group, &sh.needle, line);
            }
        })
        .await;
    if next > w.from {
        w.tries = 0;
        w.from = next;
    }
    r?;
    sh.advance((w.to + 1).saturating_sub(w.from));
    Ok(())
}

async fn worker(opts: &NntpOptions, group: &str, sh: &Shared<'_>, o: &DirectOptions, index: usize) {
    // gestaffelt verbinden, um den Server nicht zu fluten
    tokio::time::sleep(Duration::from_millis(index as u64 * 50)).await;
    let mut gc = GroupConn::new(opts, group);
    while !sh.failed.load(Ordering::SeqCst) {
        let work = {
            let mut q = sh.queue.lock().unwrap();
            let w = q.pop_front();
            if w.is_some() {
                sh.busy.fetch_add(1, Ordering::SeqCst);
            }
            w
        };
        let Some(mut w) = work else {
            if sh.busy.load(Ordering::SeqCst) == 0 {
                break;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
            continue;
        };
        let mut leave = false;
        if let Err(e) = scan_range(&mut gc, sh, &mut w).await {
            gc.conn = None;
            let limit = e.is_limit() || matches!(e.code(), 481 | 482 | 502);
            // Verbindungslimit: Mit den übrigen Verbindungen weitermachen, solange es noch welche gibt
            leave = limit && sh.workers.load(Ordering::SeqCst) > 1;
            if !leave {
                w.tries += 1;
            }
            if w.from <= w.to {
                if w.tries > o.retries {
                    sh.fail(e.to_string());
                } else {
                    sh.queue.lock().unwrap().push_front(w);
                }
            }
            if !leave {
                sh.busy.fetch_sub(1, Ordering::SeqCst);
                tokio::time::sleep(o.retry_delay).await;
                continue;
            }
        }
        // erst abmelden, dann „busy“ senken: So bleibt immer jemand für den zurückgelegten Bereich zuständig
        if leave {
            let still = sh.workers.fetch_sub(1, Ordering::SeqCst) > 1;
            sh.busy.fetch_sub(1, Ordering::SeqCst);
            if still {
                return;
            }
            sh.workers.fetch_add(1, Ordering::SeqCst);
            continue;
        }
        sh.busy.fetch_sub(1, Ordering::SeqCst);
    }
    sh.workers.fetch_sub(1, Ordering::SeqCst);
    gc.quit().await;
}

async fn search_group(group: &str, needle: &Regex, range: (i64, i64), srv: &DirectServer, o: &DirectOptions, on: &OnProgress) -> Result<Vec<NzbDocument>, SearchError> {
    let err = |e: NntpErr| SearchError::new(e.to_string());
    let mut gc = GroupConn::new(&srv.opts, group);
    let info = {
        let mut attempt = 0;
        loop {
            attempt += 1;
            match gc.ready().await {
                Ok((_, Some(i))) => break i,
                Ok((_, None)) => return Err(SearchError::new("Gruppe konnte nicht gewählt werden")),
                // Gruppe gibt es nicht: nicht wiederholen
                Err(e) if e.code() == 411 || attempt >= o.retries => return Err(err(e)),
                Err(_) => tokio::time::sleep(o.retry_delay).await,
            }
        }
    };
    if info.count == 0 || info.last < info.first {
        gc.quit().await;
        return Ok(vec![]);
    }
    let (first, last) = (info.first, info.last);
    let head = probe(&mut gc, first, last.min(first.saturating_add(o.probe)), o).await.map_err(err)?;
    let tail = probe(&mut gc, first.max(last.saturating_sub(o.probe)), last, o).await.map_err(err)?;
    if head.is_some_and(|d| d > range.1) {
        return Err(SearchError::new("Der Upload ist älter als alles, was der Server in dieser Gruppe noch hat"));
    }
    if tail.is_some_and(|d| d < range.0) {
        return Err(SearchError::new("In dieser Gruppe gibt es noch keine Artikel aus dem Zeitraum des Uploads"));
    }
    let from = if head.is_some_and(|d| d >= range.0) { first } else { boundary(&mut gc, first, last, range.0, true, o).await.map_err(err)? };
    let to = if tail.is_some_and(|d| d <= range.1) { last } else { boundary(&mut gc, from, last, range.1, false, o).await.map_err(err)? };
    gc.quit().await;

    let total = to - from + 1;
    on(Progress::Step(format!("Durchsuche {total} Artikel in {group} …")));
    let mut queue = VecDeque::new();
    let mut a = from;
    while a <= to {
        let b = to.min(a.saturating_add(o.step - 1));
        queue.push_back(Work { from: a, to: b, tries: 0 });
        a = b + 1;
    }
    let n = srv.connections.max(1).min(queue.len());
    let sh = Shared {
        queue: Mutex::new(queue),
        busy: AtomicUsize::new(0),
        workers: AtomicUsize::new(n),
        failed: AtomicBool::new(false),
        error: Mutex::new(None),
        done: AtomicU64::new(0),
        total,
        found: Mutex::new(Collector::default()),
        needle: needle.clone(),
        on,
        last_pct: AtomicU64::new(0),
    };
    // alle Arbeiter gleichzeitig; wird die Suche abgebrochen, fallen mit ihr auch die Verbindungen weg
    let mut tasks: Vec<std::pin::Pin<Box<dyn Future<Output = ()> + Send + '_>>> = (0..n).map(|i| Box::pin(worker(&srv.opts, group, &sh, o, i)) as _).collect();
    std::future::poll_fn(|cx| {
        tasks.retain_mut(|t| t.as_mut().poll(cx).is_pending());
        if tasks.is_empty() { std::task::Poll::Ready(()) } else { std::task::Poll::Pending }
    })
    .await;
    drop(tasks);
    if let Some(e) = sh.error.lock().unwrap().take() {
        return Err(SearchError::new(e));
    }
    Ok(sh.found.into_inner().unwrap().finish())
}

/// Durchsucht die Gruppen des Links im Zeitraum um das Upload-Datum. Leere Liste = nichts gefunden.
/// Die Suche in weiteren Gruppen entfällt, sobald eine Gruppe etwas geliefert hat.
pub async fn direct_search(link: &NzbLink, srv: &DirectServer, o: &DirectOptions, on: &OnProgress) -> Result<Vec<NzbDocument>, SearchError> {
    if link.groups.is_empty() {
        return Err(SearchError::new("nicht möglich, der Link nennt keine Usenet-Gruppe"));
    }
    let range = match link.date {
        None => return Err(SearchError::new("nicht möglich, der Link nennt kein (gültiges) Datum")),
        Some(LinkDate::Time(t)) => (t - o.hours * HOUR, t + o.hours * HOUR),
        Some(LinkDate::Day(t)) => (t - o.hours * HOUR, t + (24 + o.hours) * HOUR),
    };
    let needle = RegexBuilder::new(&regex::escape(&link.header))
        .case_insensitive(true)
        .build()
        .map_err(|_| SearchError::new("der Suchtext ist zu lang"))?;
    let on = Arc::clone(on);
    let mut problems = vec![];
    for group in &link.groups {
        on(Progress::Step(format!("Direktsuche in {group}: Zeitraum bestimmen …")));
        match search_group(group, &needle, range, srv, o, &on).await {
            Ok(docs) if docs.is_empty() => {}
            Ok(docs) => return Ok(docs),
            Err(e) => problems.push(format!("{group}: {e}")),
        }
    }
    if problems.is_empty() { Ok(vec![]) } else { Err(SearchError::new(problems.join("; "))) }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dates() {
        let t = 1_736_992_800; // 16.01.2025 02:00 UTC
        for s in [
            "Thu, 16 Jan 2025 02:00:00 GMT",
            "Thu, 16 Jan 2025 02:00:00 +0000 (UTC)",
            "16 Jan 2025 03:00:00 +0100",
            "Mon, 16 Jan 2025 02:00:00 GMT",
            "16 Jan 2025 02:00:00",
        ] {
            assert_eq!(parse_date(s.as_bytes()), Some(t), "{s}");
        }
        for s in ["", "gestern", "\u{fc}", "Thu,"] {
            assert_eq!(parse_date(s.as_bytes()), None, "{s}");
        }
    }

    #[test]
    fn medians() {
        assert_eq!(median(vec![]), None);
        assert_eq!(median(vec![5, 1, 3]), Some(3));
        assert_eq!(median(vec![1, 4]), Some(2));
    }

    #[test]
    fn collects_files_and_segments() {
        let re = RegexBuilder::new("abc").case_insensitive(true).build().unwrap();
        let mut c = Collector::default();
        let mut add = |s: &str, id: &str| c.add("a.b", &re, format!("7\t{s}\tp@x\tThu, 16 Jan 2025 02:00:00 GMT\t<{id}>\t\t100\t2").as_bytes());
        add("ABC [1/2] - &quot;x.rar&quot; yEnc (2/2)", "2@x");
        add("ABC [1/2] - &quot;x.rar&quot; yEnc (1/2)", "1@x");
        add("ABC [1/2] - &quot;x.rar&quot; yEnc (1/2)", "1b@x");
        add("ABC [2/2] - \"y.rar\" yEnc (1/1)", "3@x");
        add("etwas anderes", "4@x");
        c.add("a.b", &re, b"8\tabc");
        let docs = c.finish();
        assert_eq!(docs.len(), 1);
        let f = &docs[0].files;
        assert_eq!(f.len(), 2);
        assert_eq!(f[0].subject, "ABC [1/2] - \"x.rar\" yEnc (1/2)");
        assert_eq!(f[0].segments.iter().map(|s| (s.number, s.message_id.as_str())).collect::<Vec<_>>(), [(1, "1@x"), (2, "2@x")]);
        assert_eq!((f[0].date, f[0].segments[0].bytes, f[0].groups[0].as_str()), (1_736_992_800, 100, "a.b"));
    }
}
