//! nzblnk:-Links: sucht im Hintergrund die passende NZB (Crate nb-nzblnk) und stellt sie in die Warteschlange.
//! Stand und Ergebnis jeder Suche gehen als Live-Ereignis „nzblnk“ an die Oberfläche.
use crate::engine::{AppError, Engine};
use crate::server::Ctx;
use nb_core::Config;
use nb_core::util::{new_id, now_ms};
use nb_nzblnk::{DirectPermit, DirectServer, DirectSource, NzbLink, Progress, SITES, SearchError, SearchPlan, Site};
use serde::Serialize;
use serde_json::json;
use std::sync::{Arc, Mutex};
use std::time::Duration;

/// So viele Suchen merkt sich NeoBinz höchstens (laufende und fehlgeschlagene).
const MAX_ENTRIES: usize = 30;
/// Höchstens so viele Verbindungen für die Direktsuche (Standard von NZB Monkey Go).
const MAX_CONNECTIONS: u32 = 20;
/// Zeit ohne Antwort des Usenet-Servers, bis eine Abfrage wiederholt wird.
const NNTP_TIMEOUT_MS: u64 = 15_000;
/// Fertige Suchen verschwinden nach dieser Zeit aus der Anzeige.
const DONE_VISIBLE: Duration = Duration::from_secs(20);

#[derive(Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Status {
    Searching,
    Done,
    Failed,
}

#[derive(Clone, Serialize)]
struct SourceView {
    name: String,
    text: String,
    ok: bool,
}

/// Eine Suche, wie die Oberfläche sie sieht (ohne Link und Passwort).
#[derive(Clone, Serialize)]
pub struct LinkView {
    id: String,
    title: String,
    status: Status,
    step: String,
    percent: Option<f64>,
    sources: Vec<SourceView>,
    message: String,
    added: i64,
}

struct Entry {
    view: LinkView,
    link: String,
    task: Option<tokio::task::AbortHandle>,
}

#[derive(Default)]
pub struct Links {
    list: Mutex<Vec<Entry>>,
    /// nur eine Direktsuche gleichzeitig (sie braucht die Verbindungen)
    direct: Arc<tokio::sync::Mutex<()>>,
}

impl Links {
    pub fn view(&self) -> Vec<LinkView> {
        self.list.lock().unwrap().iter().map(|e| e.view.clone()).collect()
    }
    pub fn searching(&self) -> bool {
        self.list.lock().unwrap().iter().any(|e| e.view.status == Status::Searching)
    }
    fn update(&self, id: &str, f: impl FnOnce(&mut LinkView)) {
        if let Some(e) = self.list.lock().unwrap().iter_mut().find(|e| e.view.id == id) {
            f(&mut e.view);
        }
    }
    /// Entfernt eine Suche aus der Liste; eine laufende wird abgebrochen.
    pub fn remove(&self, id: &str) -> bool {
        let mut l = self.list.lock().unwrap();
        let Some(i) = l.iter().position(|e| e.view.id == id) else { return false };
        if let Some(t) = l.remove(i).task {
            t.abort();
        }
        true
    }
    /// Link einer fehlgeschlagenen Suche (für „Erneut suchen“).
    pub fn failed_link(&self, id: &str) -> Option<String> {
        let l = self.list.lock().unwrap();
        l.iter().find(|e| e.view.id == id && e.view.status == Status::Failed).map(|e| e.link.clone())
    }
}

/// Schickt den Stand aller Suchen an die offenen Oberflächen.
pub fn publish(ctx: &Ctx) {
    ctx.broadcast("nzblnk", &json!({ "links": ctx.links.view() }));
}

/// Leiht für die Direktsuche Verbindungen des Hauptservers aus.
struct Borrow {
    engine: Engine,
    lock: Arc<tokio::sync::Mutex<()>>,
    server: nb_core::ServerConfig,
}

impl DirectSource for Borrow {
    fn acquire(&self) -> nb_nzblnk::DirectFuture<'_> {
        Box::pin(async move {
            let guard = self.lock.clone().lock_owned().await;
            let lease = self.engine.lend_connections(&self.server.id, MAX_CONNECTIONS).await;
            DirectPermit {
                server: DirectServer {
                    opts: nb_nntp::NntpOptions::from_server(&self.server, Some(NNTP_TIMEOUT_MS)),
                    connections: lease.count as usize,
                },
                // Reihenfolge: erst die Verbindungen zurückgeben, dann die nächste Direktsuche zulassen
                hold: Box::new((lease, guard)),
            }
        })
    }
}

fn plan(ctx: &Ctx, cfg: &Config) -> Result<SearchPlan, AppError> {
    let n = &cfg.nzblnk;
    // nur für Tests: alle Suchseiten auf einen Mock-Server umlenken
    let test_base = std::env::var("NEOBINZ_TEST_NZBSITES").ok().filter(|s| !s.is_empty());
    let sites: Vec<Site> = SITES
        .iter()
        .filter(|(id, ..)| match *id {
            "nzbindex" => n.nzbindex,
            "nzbking" => n.nzbking,
            _ => n.binsearch,
        })
        .map(|(id, kind, name, base)| Site {
            kind: *kind,
            name: name.to_string(),
            base: test_base.as_ref().map_or_else(|| base.to_string(), |b| format!("{b}/{id}")),
        })
        .collect();
    let mut p = SearchPlan { sites, ..Default::default() };
    if n.direct {
        // Backup-Server (oft Block-Konten mit begrenztem Volumen) bleiben außen vor
        let server = cfg.servers.iter().filter(|s| s.enabled && s.priority == 0).max_by_key(|s| s.connections);
        match server {
            None => p.direct_note = Some("nicht möglich, es ist kein Hauptserver eingerichtet".into()),
            Some(s) if !s.username.is_empty() && s.password.is_empty() => p.direct_note = Some(format!("nicht möglich, beim Server {} fehlt das Passwort", s.name)),
            Some(s) => p.direct = Some(Arc::new(Borrow { engine: ctx.engine.clone(), lock: ctx.links.direct.clone(), server: s.clone() })),
        }
    }
    if p.sites.is_empty() && !n.direct {
        return Err(AppError::bad("Für NZB-Links ist keine Suche eingeschaltet (Einstellungen → NZB-Links)"));
    }
    Ok(p)
}

/// Startet die Suche zu einem Link und liefert ihre Kennung. Läuft dieselbe Suche schon, gibt es keine zweite.
pub fn start(ctx: &Arc<Ctx>, raw: &str) -> Result<String, AppError> {
    let link = nb_nzblnk::parse_link(raw).map_err(|e| AppError::bad(e.to_string()))?;
    let plan = plan(ctx, &ctx.engine.config())?;
    let id = new_id();
    {
        let mut l = ctx.links.list.lock().unwrap();
        if let Some(e) = l.iter().find(|e| e.view.status == Status::Searching && e.link == raw) {
            return Ok(e.view.id.clone());
        }
        // Platz schaffen: zuerst die älteste nicht mehr laufende Suche
        if l.len() >= MAX_ENTRIES {
            match l.iter().position(|e| e.view.status != Status::Searching) {
                Some(i) => drop(l.remove(i)),
                None => return Err(AppError::new(429, "Es laufen schon zu viele Suchen – bitte kurz warten")),
            }
        }
        let view = LinkView {
            id: id.clone(),
            title: link.title.clone(),
            status: Status::Searching,
            step: "Suche beginnt …".into(),
            percent: None,
            sources: vec![],
            message: String::new(),
            added: now_ms(),
        };
        // Der Eintrag steht in der Liste, bevor die Suche ihn ändern kann: Sie wartet auf dieselbe Sperre
        let task = tokio::spawn(run(ctx.clone(), id.clone(), link.clone(), plan)).abort_handle();
        l.push(Entry { view, link: raw.to_string(), task: Some(task) });
    }
    ctx.engine.log("info", format!("NZB-Link „{}“: Suche beginnt", link.title));
    publish(ctx);
    Ok(id)
}

async fn run(ctx: Arc<Ctx>, id: String, link: NzbLink, plan: SearchPlan) {
    let (c, i, title) = (ctx.clone(), id.clone(), link.title.clone());
    let on: nb_nzblnk::OnProgress = Arc::new(move |p| {
        if let Progress::Source { name, text, .. } = &p {
            c.engine.log("info", format!("NZB-Link „{title}“: {name}: {text}"));
        }
        c.links.update(&i, |v| match p {
            Progress::Step(s) => {
                v.step = s;
                v.percent = None;
            }
            Progress::Percent(x) => v.percent = Some(x),
            Progress::Source { name, text, ok } => v.sources.push(SourceView { name, text, ok }),
        });
        publish(&c);
    });
    let http = crate::http::client(Duration::from_secs(30));
    let r = match nb_nzblnk::find_nzb(&link, &plan, &http, &on).await {
        Ok(f) => {
            let xml = crate::compat::serialize_nzb(&f.doc);
            let what = format!("{} ({})", f.source, f.check.describe());
            // „nzblnk.nzb“ statt des Titels: ein „{{…}}“ im Titel darf nicht als Passwort gelten
            match ctx.engine.add_nzb(&xml, "nzblnk.nzb", link.password.clone(), None, Some(link.title.clone()), false).await {
                Ok(_) => Ok(what),
                Err(e) => Err(SearchError(e.msg)),
            }
        }
        Err(e) => Err(e),
    };
    match &r {
        Ok(what) => ctx.engine.log("info", format!("NZB-Link „{}“: NZB von {what} wird geladen", link.title)),
        Err(e) => ctx.engine.log("warn", format!("NZB-Link „{}“: {e}", link.title)),
    }
    let done = r.is_ok();
    ctx.links.update(&id, |v| {
        v.percent = None;
        v.step.clear();
        (v.status, v.message) = match r {
            Ok(what) => (Status::Done, what),
            Err(e) => (Status::Failed, e.to_string()),
        };
    });
    publish(&ctx);
    if done {
        tokio::time::sleep(DONE_VISIBLE).await;
        ctx.links.remove(&id);
        publish(&ctx);
    }
}
