//! HTTP-Anfragen an Indexer (reqwest + rustls/ring, ohne prozessweiten Krypto-Provider).
//! Meldungen enthalten nie die URL, weil Newznab den API-Schlüssel in der Anfrage trägt.
use crate::IndexerError;
use reqwest::header::{HeaderMap, HeaderName, HeaderValue, ACCEPT, LOCATION, USER_AGENT};
use reqwest::redirect::Policy;
use std::sync::{Arc, OnceLock};
use std::time::Duration;
use url::Url;

const UA: &str = "NeoBinz/0.1 (+Usenet-Downloader)";
const TIMEOUT: Duration = Duration::from_millis(25_000);
/// Obergrenze für eine Antwort (Schutz vor endlosen Antworten)
const MAX_BODY: usize = 128 * 1024 * 1024;

struct Clients {
    follow: reqwest::Client,
    manual: reqwest::Client,
}

// ring ist bewusst gewählt (keine C-Bibliothek wie aws-lc); die Warnung betrifft nur fehlende Post-Quanten-Verfahren.
#[allow(deprecated)]
fn tls_config() -> Result<rustls::ClientConfig, String> {
    let provider = Arc::new(rustls::crypto::ring::default_provider());
    let mut roots = rustls::RootCertStore::empty();
    roots.extend(webpki_roots::TLS_SERVER_ROOTS.iter().cloned());
    Ok(rustls::ClientConfig::builder_with_provider(provider)
        .with_safe_default_protocol_versions()
        .map_err(|e| e.to_string())?
        .with_root_certificates(roots)
        .with_no_client_auth())
}

fn build(policy: Policy) -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        .use_preconfigured_tls(tls_config()?)
        .redirect(policy)
        .timeout(TIMEOUT)
        // keine Verbindungen über Aufrufe hinweg halten (laufzeitunabhängig, keine alten Sockets)
        .pool_max_idle_per_host(0)
        .build()
        .map_err(|_| "HTTP-Client konnte nicht erstellt werden".to_string())
}

fn clients() -> Result<&'static Clients, IndexerError> {
    static C: OnceLock<Result<Clients, String>> = OnceLock::new();
    C.get_or_init(|| Ok(Clients { follow: build(Policy::limited(20))?, manual: build(Policy::none())? }))
        .as_ref()
        .map_err(|e| IndexerError::new(format!("Indexer nicht erreichbar ({e})")))
}

/// Grund eines Netzwerkfehlers in der Art von Node (`ECONNREFUSED` usw.), ohne URL.
fn why(e: &reqwest::Error) -> String {
    if e.is_timeout() {
        return "Zeitüberschreitung".into();
    }
    let mut src: Option<&(dyn std::error::Error + 'static)> = std::error::Error::source(e);
    while let Some(s) = src {
        if let Some(io) = s.downcast_ref::<std::io::Error>() {
            use std::io::ErrorKind as K;
            return match io.kind() {
                K::ConnectionRefused => "ECONNREFUSED",
                K::ConnectionReset => "ECONNRESET",
                K::ConnectionAborted => "ECONNABORTED",
                K::TimedOut => "Zeitüberschreitung",
                K::NotFound => "ENOTFOUND",
                K::AddrNotAvailable => "EADDRNOTAVAIL",
                K::HostUnreachable => "EHOSTUNREACH",
                K::NetworkUnreachable => "ENETUNREACH",
                K::UnexpectedEof => "Verbindung vorzeitig beendet",
                _ => "Netzwerkfehler",
            }
            .into();
        }
        let text = s.to_string().to_ascii_lowercase();
        if text.contains("dns error") || text.contains("failed to lookup") {
            return "ENOTFOUND".into();
        }
        if text.contains("certificate") || text.contains("tls") {
            return "TLS-Fehler".into();
        }
        src = s.source();
    }
    if e.is_connect() { "Verbindung fehlgeschlagen".into() } else { "Netzwerkfehler".into() }
}

fn unreachable(reason: &str) -> IndexerError {
    IndexerError::new(format!("Indexer nicht erreichbar ({reason})"))
}

/// Gelesene HTTP-Antwort.
pub struct Resp {
    pub status: u16,
    pub headers: HeaderMap,
    pub body: Vec<u8>,
}

impl Resp {
    pub fn ok(&self) -> bool {
        (200..300).contains(&self.status)
    }
    pub fn header(&self, name: &str) -> Option<&str> {
        self.headers.get(name).and_then(|v| v.to_str().ok())
    }
    /// Text wie `res.text()`: UTF-8 (verlustbehaftet), BOM entfernt.
    pub fn text(&self) -> String {
        let s = String::from_utf8_lossy(&self.body);
        s.strip_prefix('\u{feff}').unwrap_or(&s).to_string()
    }
    /// JSON wie `res.json()`.
    pub fn json(&self) -> Option<serde_json::Value> {
        serde_json::from_str(&self.text()).ok()
    }
}

/// Eine Anfrage; `follow` = Weiterleitungen automatisch folgen.
pub async fn request(url: &str, headers: &[(&str, &str)], follow: bool) -> Result<Resp, IndexerError> {
    let c = clients()?;
    let client = if follow { &c.follow } else { &c.manual };
    let parsed = Url::parse(url).map_err(|_| unreachable("ungültige Adresse"))?;
    let mut h = HeaderMap::new();
    h.insert(USER_AGENT, HeaderValue::from_static(UA));
    for (k, v) in headers {
        if let (Ok(k), Ok(v)) = (HeaderName::from_bytes(k.as_bytes()), HeaderValue::from_str(v)) {
            h.insert(k, v);
        }
    }
    let mut res = client.get(parsed).headers(h).send().await.map_err(|e| unreachable(&why(&e)))?;
    let status = res.status().as_u16();
    let headers = res.headers().clone();
    let mut body = Vec::new();
    loop {
        match res.chunk().await {
            Ok(Some(b)) => {
                if body.len() + b.len() > MAX_BODY {
                    return Err(IndexerError::new("Antwort des Indexers ist zu groß"));
                }
                body.extend_from_slice(&b);
            }
            Ok(None) => break,
            Err(e) => return Err(unreachable(&why(&e))),
        }
    }
    Ok(Resp { status, headers, body })
}

/// Gleiche Herkunft (Schema, Host, Port) wie `new URL(a).origin === new URL(b).origin`.
pub fn same_origin(a: &str, b: &str) -> bool {
    match (Url::parse(a), Url::parse(b)) {
        (Ok(a), Ok(b)) => {
            let (oa, ob) = (a.origin(), b.origin());
            oa.is_tuple() && oa == ob
        }
        _ => false,
    }
}

/// Anfrage mit API-Schlüssel im Header: Weiterleitungen werden selbst verfolgt,
/// der Schlüssel geht nur an die Herkunft des Indexers.
pub async fn keyed_request(url: &str, base: &str, key: &str, accept: &str) -> Result<Resp, IndexerError> {
    let mut u = url.to_string();
    for _ in 0..6 {
        let mut headers: Vec<(&str, &str)> = vec![(ACCEPT.as_str(), accept)];
        if same_origin(&u, base) {
            headers.push(("X-API-Key", key));
        }
        let res = request(&u, &headers, false).await?;
        if (300..400).contains(&res.status) {
            let Some(loc) = res.header(LOCATION.as_str()) else {
                return Err(IndexerError::new("Weiterleitung ohne Ziel"));
            };
            let next = Url::parse(&u)
                .and_then(|cur| cur.join(loc))
                .map_err(|_| IndexerError::new("Weiterleitung mit ungültigem Ziel"))?;
            u = next.to_string();
            continue;
        }
        return Ok(res);
    }
    Err(IndexerError::new("Zu viele Weiterleitungen"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn origin_compare() {
        assert!(same_origin("http://a.example/x?y", "http://a.example:80/api"));
        assert!(!same_origin("http://a.example:81/x", "http://a.example/api"));
        assert!(!same_origin("https://a.example/x", "http://a.example/api"));
        assert!(!same_origin("kaputt", "http://a.example/api"));
    }

    #[test]
    fn client_builds_without_global_provider() {
        assert!(clients().is_ok());
    }
}
