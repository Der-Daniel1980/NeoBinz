//! NNTP-Client (Port von nntp.ts): Verbindung mit/ohne TLS, AUTHINFO, BODY mit
//! Dot-Unstuffing, Zeitüberschreitungen, Fehlerklassifizierung und Verbindungstest.
//!
//! Eine [`NntpConnection`] darf von mehreren Tasks gleichzeitig benutzt werden; die Kommandos
//! werden intern nacheinander ausgeführt (wie die Warteschlange der TS-Ausgabe).

mod tls;

use std::io;
use std::net::SocketAddr;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex as StdMutex};
use std::time::{Duration, Instant};

use memchr::{memchr, memmem};
use nb_core::types::ServerConfig;
use serde::{Deserialize, Serialize};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::net::TcpStream;
use tokio::sync::{Mutex, watch};
use tokio::time::timeout;

// ---------------------------------------------------------------------------
// Fehler
// ---------------------------------------------------------------------------

/// Artikel fehlt auf dem Server (430/423).
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
#[error("Artikel nicht gefunden: <{message_id}>")]
pub struct ArticleNotFoundError {
    pub code: u16,
    /// ohne spitze Klammern
    pub message_id: String,
}

/// Protokoll-, Anmelde- oder Netzwerkfehler. `code` = NNTP-Statuscode, 0 bei Netzwerkfehlern.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
#[error("{message}")]
pub struct NntpError {
    pub code: u16,
    pub message: String,
    /// Server lehnt nur wegen zu vieler gleichzeitiger Verbindungen ab (kein Zugangsdatenfehler).
    pub limit: bool,
    /// Fehler betrifft den Artikel, nicht Verbindung oder Server: BODY-Antwort weder 222 noch 430/423,
    /// Abbruch oder Zeitüberschreitung mitten im Rumpf, ungültige Message-ID.
    pub article: bool,
    /// Server lehnte BODY insgesamt ab (400/403/481/482/502, z. B. Kontingent aufgebraucht oder Konto
    /// abgelaufen): Fehler des Servers, nicht des Artikels.
    pub rejected: bool,
}

impl NntpError {
    /// Neuer Fehler ohne Limit-Kennzeichen.
    pub fn new(code: u16, message: impl Into<String>) -> Self {
        Self { code, message: message.into(), limit: false, article: false, rejected: false }
    }

    /// Derselbe Fehler, als Artikelfehler gekennzeichnet.
    pub fn for_article(mut self) -> Self {
        self.article = true;
        self
    }
}

/// Fehler dieses Crates.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum Error {
    #[error(transparent)]
    ArticleNotFound(#[from] ArticleNotFoundError),
    #[error(transparent)]
    Nntp(#[from] NntpError),
}

impl Error {
    /// NNTP-Statuscode (0 bei Netzwerkfehlern).
    pub fn code(&self) -> u16 {
        match self {
            Error::ArticleNotFound(e) => e.code,
            Error::Nntp(e) => e.code,
        }
    }

    /// Ablehnung wegen Verbindungslimit.
    pub fn is_limit(&self) -> bool {
        matches!(self, Error::Nntp(e) if e.limit)
    }

    /// Artikel nicht gefunden (430/423).
    pub fn is_not_found(&self) -> bool {
        matches!(self, Error::ArticleNotFound(_))
    }

    /// Fehler des Artikels (zählt gegen das Segment), nicht der Verbindung oder des Servers.
    pub fn is_article_error(&self) -> bool {
        matches!(self, Error::Nntp(e) if e.article)
    }
    /// Server lehnte den Abruf insgesamt ab (Kontingent, Konto, Dienst): wie ein Serverfehler behandeln.
    pub fn is_rejected(&self) -> bool {
        matches!(self, Error::Nntp(e) if e.rejected)
    }
    /// Ungültige Message-ID (vor dem Senden erkannt): wie „nicht gefunden“ behandeln.
    pub fn is_invalid_message_id(&self) -> bool {
        matches!(self, Error::Nntp(e) if e.article && e.code == 0 && e.message.starts_with(INVALID_ID_PREFIX))
    }
}

const INVALID_ID_PREFIX: &str = "Ungültige Message-ID: ";

/// Ergebnis-Typ dieses Crates.
pub type Result<T> = std::result::Result<T, Error>;

/// BODY-Antworten, mit denen der Server den Zugang insgesamt ablehnt (nicht den einzelnen Artikel):
/// 400 Dienst nicht verfügbar, 403 interner Fehler, 481/482 Anmeldung/Konto, 502 Zugriff verweigert
/// (z. B. Kontingent aufgebraucht).
pub fn is_server_rejection(code: u16) -> bool {
    matches!(code, 400 | 403 | 481 | 482 | 502)
}

/// Verbindungslimit in einer BODY-Ablehnung nach erfolgreicher Anmeldung: nur eindeutige Hinweise.
/// „quota exceeded“ oder „download limit reached“ sind Kontingent-Meldungen, keine Verbindungslimits.
pub fn is_body_connection_limit(text: &str) -> bool {
    let t = text.to_ascii_lowercase();
    t.contains("too many connections")
        || t.contains("connection limit")
        || t.contains("connections in use")
        || t.contains("connection in use")
        || t.contains("already logged")
}

/// Ablehnung des Zugangs wegen Kontingent/Konto – wie eine BODY-Ablehnung behandeln (andere Server übernehmen).
fn quota_rejection(code: u16, text: &str) -> NntpError {
    NntpError { code, message: format!("Server lehnt den Zugang ab ({code} {text})"), limit: false, article: false, rejected: true }
}

/// Kontingent- bzw. Kontomeldung des Anbieters (nie ein Verbindungslimit).
pub fn is_quota_text(text: &str) -> bool {
    let t = text.to_ascii_lowercase();
    ["quota", "expired", "download limit", "traffic", "volume", "credit", "block account"].iter().any(|p| t.contains(p))
}

/// Erkennt Ablehnungen wegen Verbindungslimit (viele Anbieter nutzen dafür ebenfalls 481/482/502).
pub fn is_connection_limit(code: u16, text: &str) -> bool {
    // Kontingent- und Kontomeldungen („quota exceeded“, „download limit reached“, „account expired“) sind kein Verbindungslimit
    if is_quota_text(text) {
        return false;
    }
    if code == 400 {
        return true;
    }
    let t = text.to_ascii_lowercase();
    ["connection", "too many", "limit", "maximum", "exceed", "session", "in use", "already logged"]
        .iter()
        .any(|p| t.contains(p))
}

// ---------------------------------------------------------------------------
// Optionen und Ergebnis des Verbindungstests
// ---------------------------------------------------------------------------

/// Verbindungsdaten eines Servers.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NntpOptions {
    pub host: String,
    pub port: u16,
    pub ssl: bool,
    pub reject_unauthorized: bool,
    pub username: String,
    pub password: String,
    /// Zeitüberschreitung ohne Antwort; Standard 60 s
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub timeout_ms: Option<u64>,
}

impl NntpOptions {
    /// Optionen aus einer Server-Konfiguration.
    pub fn from_server(cfg: &ServerConfig, timeout_ms: Option<u64>) -> Self {
        Self {
            host: cfg.host.clone(),
            port: cfg.port,
            ssl: cfg.ssl,
            reject_unauthorized: cfg.reject_unauthorized,
            username: cfg.username.clone(),
            password: cfg.password.clone(),
            timeout_ms,
        }
    }
}

/// Ergebnis von [`test_server`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TestServerResult {
    pub ok: bool,
    pub message: String,
    pub latency_ms: u64,
}

/// Artikelbereich einer Gruppe (Antwort auf GROUP).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct GroupInfo {
    /// ungefähre Anzahl der Artikel
    pub count: u64,
    pub first: u64,
    pub last: u64,
}

/// Rückruf für empfangene Bytes (Geschwindigkeitsanzeige).
pub type OnBytes = Arc<dyn Fn(usize) + Send + Sync>;

const DEFAULT_TIMEOUT_MS: u64 = 60_000;
const READ_CHUNK: usize = 64 * 1024;
const INITIAL_BUF: usize = 128 * 1024;
const MAX_STATUS_LINE: usize = 65_536;
/// Längste angenommene Zeile einer Artikel-Übersicht
const MAX_OVERVIEW_LINE: usize = 1024 * 1024;

// ---------------------------------------------------------------------------
// Hilfen
// ---------------------------------------------------------------------------

/// JS-`\s`.
fn is_js_space(c: char) -> bool {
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

fn first_chars(s: &str, n: usize) -> &str {
    match s.char_indices().nth(n) {
        Some((i, _)) => &s[..i],
        None => s,
    }
}

fn not_found_host(host: &str) -> NntpError {
    NntpError::new(0, format!("Server \"{host}\" nicht gefunden (Hostname/Internet prüfen)"))
}

fn timeout_error(timeout_ms: u64, host: &str) -> NntpError {
    // Math.round(ms / 1000)
    NntpError::new(0, format!("Zeitüberschreitung ({} s ohne Antwort von {host})", timeout_ms.saturating_add(500) / 1000))
}

fn closed_error() -> NntpError {
    NntpError::new(0, "Verbindung geschlossen")
}

fn not_connected() -> Error {
    Error::Nntp(NntpError::new(0, "Nicht mit dem Server verbunden"))
}

/// Node-ähnliche Fehlercodes für Zertifikatsfehler.
fn cert_error_code(e: &rustls::CertificateError) -> String {
    use rustls::CertificateError as C;
    match e {
        C::Expired | C::ExpiredContext { .. } => "CERT_HAS_EXPIRED".into(),
        C::NotValidForName | C::NotValidForNameContext { .. } => "ERR_TLS_CERT_ALTNAME_INVALID".into(),
        C::UnknownIssuer => "UNABLE_TO_VERIFY_LEAF_SIGNATURE".into(),
        other => format!("{other:?}"),
    }
}

/// Übersetzt Socket-/TLS-Fehler in deutsche Meldungen (describeSocketError).
fn describe_io_error(e: &io::Error, host: &str) -> NntpError {
    if let Some(tls) = e.get_ref().and_then(|inner| inner.downcast_ref::<rustls::Error>()) {
        if let rustls::Error::InvalidCertificate(ce) = tls {
            return NntpError::new(
                0,
                format!("TLS-Zertifikat von {host} ungültig ({}) – ggf. Zertifikatsprüfung abschalten", cert_error_code(ce)),
            );
        }
        return NntpError::new(0, format!("Netzwerkfehler: {tls}"));
    }
    match e.kind() {
        io::ErrorKind::ConnectionRefused => NntpError::new(0, format!("Verbindung abgelehnt von {host} (Port prüfen)")),
        io::ErrorKind::TimedOut => NntpError::new(0, format!("Zeitüberschreitung bei der Verbindung zu {host}")),
        io::ErrorKind::ConnectionReset => NntpError::new(0, "Verbindung vom Server zurückgesetzt"),
        io::ErrorKind::BrokenPipe | io::ErrorKind::ConnectionAborted => NntpError::new(0, "Verbindung unterbrochen"),
        io::ErrorKind::UnexpectedEof => NntpError::new(0, "Verbindung vom Server getrennt"),
        _ => NntpError::new(0, format!("Netzwerkfehler: {e}")),
    }
}

// ---------------------------------------------------------------------------
// Leitung: Socket + Empfangspuffer
// ---------------------------------------------------------------------------

trait Io: AsyncRead + AsyncWrite + Send + Unpin {}
impl<T: AsyncRead + AsyncWrite + Send + Unpin> Io for T {}

struct Wire {
    io: Box<dyn Io>,
    buf: Vec<u8>,
    start: usize,
    end: usize,
}

struct Response {
    code: u16,
    text: String,
}

/// Fehler eines Vorgangs: `Fatal` zerstört die Verbindung (wie `fail()` in TS), `Soft` nicht.
enum OpError {
    Fatal(NntpError),
    Soft(Error),
}

impl From<OpError> for Error {
    fn from(e: OpError) -> Self {
        match e {
            OpError::Fatal(e) => Error::Nntp(e),
            OpError::Soft(e) => e,
        }
    }
}

/// Ein laufender Vorgang auf der Leitung.
struct Session<'a> {
    wire: &'a mut Wire,
    timeout: Duration,
    timeout_ms: u64,
    host: &'a str,
    on_bytes: Option<OnBytes>,
}

impl Session<'_> {
    /// Liest weitere Daten in den Puffer (Fehler sind immer fatal).
    async fn fill(&mut self) -> std::result::Result<(), NntpError> {
        let w = &mut *self.wire;
        if w.start == w.end {
            w.start = 0;
            w.end = 0;
        }
        if w.buf.len() - w.end < READ_CHUNK / 4 {
            if w.start > 0 {
                w.buf.copy_within(w.start..w.end, 0);
                w.end -= w.start;
                w.start = 0;
            }
            if w.buf.len() - w.end < READ_CHUNK / 4 {
                let n = w.buf.len() * 2;
                w.buf.resize(n, 0);
            }
        }
        let end = w.end;
        match timeout(self.timeout, w.io.read(&mut w.buf[end..])).await {
            Err(_) => Err(timeout_error(self.timeout_ms, self.host)),
            Ok(Err(e)) => Err(describe_io_error(&e, self.host)),
            Ok(Ok(0)) => Err(NntpError::new(0, "Verbindung vom Server getrennt")),
            Ok(Ok(n)) => {
                w.end += n;
                if let Some(cb) = &self.on_bytes {
                    cb(n);
                }
                Ok(())
            }
        }
    }

    async fn write_line(&mut self, line: &str) -> std::result::Result<(), NntpError> {
        let mut data = Vec::with_capacity(line.len() + 2);
        data.extend_from_slice(line.as_bytes());
        data.extend_from_slice(b"\r\n");
        let io = &mut self.wire.io;
        let res = timeout(self.timeout, async {
            io.write_all(&data).await?;
            io.flush().await
        })
        .await;
        match res {
            Err(_) => Err(timeout_error(self.timeout_ms, self.host)),
            Ok(Err(e)) => Err(describe_io_error(&e, self.host)),
            Ok(Ok(())) => Ok(()),
        }
    }

    /// Statuszeile lesen: `ddd text`.
    async fn read_status(&mut self) -> std::result::Result<(u16, String), NntpError> {
        loop {
            let w = &mut *self.wire;
            let avail = &w.buf[w.start..w.end];
            if let Some(k) = memchr(b'\n', avail) {
                let raw = &avail[..k];
                let raw = raw.strip_suffix(b"\r").unwrap_or(raw);
                let line = String::from_utf8_lossy(raw).into_owned();
                w.start += k + 1;
                return parse_status(&line);
            }
            if avail.len() > MAX_STATUS_LINE {
                return Err(NntpError::new(0, "Ungültige Serverantwort (Statuszeile zu lang)"));
            }
            self.fill().await?;
        }
    }

    /// Mehrzeilige Antwort: Dot-Unstuffing und Terminatorsuche in einem Durchlauf.
    async fn read_body(&mut self) -> std::result::Result<Vec<u8>, NntpError> {
        let finder = memmem::Finder::new(b"\n.");
        let mut body: Vec<u8> = Vec::with_capacity(256 * 1024);
        let mut line_start = true;
        loop {
            let w = &mut *self.wire;
            let avail = &w.buf[w.start..w.end];
            if avail.is_empty() {
                self.fill().await?;
                continue;
            }
            // Punkt am Zeilenanfang: Stuffing oder Terminator (sonst normale Zeile)
            if line_start && avail[0] == b'.' {
                // Lookahead fehlt → auf weitere Daten warten
                let Some(&n) = avail.get(1) else {
                    self.fill().await?;
                    continue;
                };
                match n {
                    b'.' => {
                        // ".." → "."
                        w.start += 1;
                        line_start = false;
                        continue;
                    }
                    b'\n' => {
                        // tolerant: ".\n"
                        w.start += 2;
                        return Ok(body);
                    }
                    b'\r' => {
                        let Some(&n2) = avail.get(2) else {
                            self.fill().await?;
                            continue;
                        };
                        if n2 == b'\n' {
                            w.start += 3;
                            return Ok(body);
                        }
                    }
                    _ => {}
                }
            }
            match finder.find(avail) {
                Some(k) => {
                    body.extend_from_slice(&avail[..=k]);
                    w.start += k + 1;
                    line_start = true;
                }
                None => {
                    body.extend_from_slice(avail);
                    line_start = avail.last() == Some(&b'\n');
                    w.start = w.end;
                }
            }
        }
    }

    /// Mehrzeilige Antwort zeilenweise lesen (ohne CRLF, Dot-Stuffing entfernt), ohne sie ganz zu puffern.
    async fn read_lines(&mut self, on_line: &mut (dyn FnMut(&[u8]) + Send)) -> std::result::Result<(), NntpError> {
        loop {
            let w = &mut *self.wire;
            let avail = &w.buf[w.start..w.end];
            let Some(k) = memchr(b'\n', avail) else {
                if avail.len() > MAX_OVERVIEW_LINE {
                    return Err(NntpError::new(0, "Ungültige Serverantwort (Zeile zu lang)"));
                }
                self.fill().await?;
                continue;
            };
            let line = avail[..k].strip_suffix(b"\r").unwrap_or(&avail[..k]);
            let end = line == b".";
            if !end {
                on_line(if line.starts_with(b"..") { &line[1..] } else { line });
            }
            w.start += k + 1;
            if end {
                return Ok(());
            }
        }
    }

    /// Kommando senden und die (einzeilige) Antwort lesen.
    async fn command(&mut self, line: &str) -> std::result::Result<Response, NntpError> {
        self.write_line(line).await?;
        self.expect().await
    }

    async fn expect(&mut self) -> std::result::Result<Response, NntpError> {
        let (code, text) = self.read_status().await?;
        Ok(Response { code, text })
    }
}

fn parse_status(line: &str) -> std::result::Result<(u16, String), NntpError> {
    let b = line.as_bytes();
    let invalid = || NntpError::new(0, format!("Ungültige Serverantwort: {}", first_chars(line, 80)));
    if b.len() < 3 || !b[..3].iter().all(u8::is_ascii_digit) {
        return Err(invalid());
    }
    let code = u16::from(b[0] - b'0') * 100 + u16::from(b[1] - b'0') * 10 + u16::from(b[2] - b'0');
    let rest = &line[3..];
    let text = match rest.chars().next() {
        None => String::new(),
        Some(c) if is_js_space(c) => rest[c.len_utf8()..].to_string(),
        Some(_) => return Err(invalid()),
    };
    Ok((code, text))
}

async fn authenticate(s: &mut Session<'_>, opts: &NntpOptions) -> std::result::Result<(), OpError> {
    let mut r = s.command(&format!("AUTHINFO USER {}", opts.username)).await.map_err(OpError::Fatal)?;
    if r.code == 381 {
        r = s.command(&format!("AUTHINFO PASS {}", opts.password)).await.map_err(OpError::Fatal)?;
    }
    if r.code == 281 || r.code == 250 {
        return Ok(());
    }
    let soft = |code: u16, message: String, limit: bool| OpError::Soft(Error::Nntp(NntpError { code, message, limit, article: false, rejected: false }));
    if matches!(r.code, 481 | 482 | 502) && is_quota_text(&r.text) {
        return Err(OpError::Soft(Error::Nntp(quota_rejection(r.code, &r.text))));
    }
    if matches!(r.code, 481 | 482 | 502) && is_connection_limit(r.code, &r.text) {
        return Err(soft(r.code, format!("Zu viele gleichzeitige Verbindungen ({} {})", r.code, r.text), true));
    }
    if matches!(r.code, 481 | 482 | 502 | 381) {
        let server = if r.text.is_empty() { String::new() } else { format!(" – Server: {}", r.text) };
        return Err(soft(
            r.code,
            format!("Anmeldung fehlgeschlagen ({}): Benutzername oder Passwort falsch{server}", r.code),
            false,
        ));
    }
    Err(soft(r.code, format!("Anmeldung nicht möglich ({} {})", r.code, r.text), false))
}

async fn open_wire(opts: &NntpOptions) -> std::result::Result<Wire, NntpError> {
    let host = opts.host.as_str();
    let addrs: Vec<SocketAddr> = match tokio::net::lookup_host((host, opts.port)).await {
        Ok(it) => it.collect(),
        Err(_) => return Err(not_found_host(host)),
    };
    if addrs.is_empty() {
        return Err(not_found_host(host));
    }
    let mut last_err: Option<io::Error> = None;
    let mut tcp = None;
    for a in addrs {
        match TcpStream::connect(a).await {
            Ok(s) => {
                tcp = Some(s);
                break;
            }
            Err(e) => last_err = Some(e),
        }
    }
    let tcp = match (tcp, last_err) {
        (Some(t), _) => t,
        (None, Some(e)) => return Err(describe_io_error(&e, host)),
        (None, None) => return Err(not_found_host(host)),
    };
    let _ = tcp.set_nodelay(true);
    let io: Box<dyn Io> = if opts.ssl {
        let config = tls::client_config(opts.reject_unauthorized)
            .map_err(|e| NntpError::new(0, format!("Verbindung nicht möglich: {e}")))?;
        let name = rustls::pki_types::ServerName::try_from(host.to_string())
            .map_err(|e| NntpError::new(0, format!("Verbindung nicht möglich: {e}")))?;
        let stream = tokio_rustls::TlsConnector::from(config)
            .connect(name, tcp)
            .await
            .map_err(|e| describe_io_error(&e, host))?;
        Box::new(stream)
    } else {
        Box::new(tcp)
    };
    Ok(Wire { io, buf: vec![0u8; INITIAL_BUF], start: 0, end: 0 })
}

// ---------------------------------------------------------------------------
// Verbindung
// ---------------------------------------------------------------------------

/// Eine NNTP-Verbindung. Kommandos laufen nacheinander; `close()` bricht einen laufenden
/// Vorgang sofort ab.
pub struct NntpConnection {
    opts: NntpOptions,
    connected: AtomicBool,
    on_bytes: StdMutex<Option<OnBytes>>,
    wire: Mutex<Option<Wire>>,
    close_tx: watch::Sender<u64>,
}

impl std::fmt::Debug for NntpConnection {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("NntpConnection")
            .field("host", &self.opts.host)
            .field("port", &self.opts.port)
            .field("connected", &self.connected())
            .finish()
    }
}

impl NntpConnection {
    /// Neue, noch nicht verbundene Verbindung.
    pub fn new(opts: NntpOptions) -> Self {
        let (close_tx, _) = watch::channel(0u64);
        Self { opts, connected: AtomicBool::new(false), on_bytes: StdMutex::new(None), wire: Mutex::new(None), close_tx }
    }

    /// Erzeugt die Verbindung und verbindet sofort (`new` + `connect`).
    pub async fn open(opts: NntpOptions) -> Result<Self> {
        let c = Self::new(opts);
        c.connect().await?;
        Ok(c)
    }

    /// Die Verbindungsdaten.
    pub fn opts(&self) -> &NntpOptions {
        &self.opts
    }

    /// Verbunden und angemeldet.
    pub fn connected(&self) -> bool {
        self.connected.load(Ordering::SeqCst)
    }

    /// Rückruf für empfangene Bytes setzen (je gelesenem Paket).
    pub fn set_on_bytes(&self, cb: Option<OnBytes>) {
        if let Ok(mut g) = self.on_bytes.lock() {
            *g = cb;
        }
    }

    fn on_bytes(&self) -> Option<OnBytes> {
        self.on_bytes.lock().ok().and_then(|g| g.clone())
    }

    fn timeout_ms(&self) -> u64 {
        self.opts.timeout_ms.unwrap_or(DEFAULT_TIMEOUT_MS)
    }

    fn session<'a>(&'a self, wire: &'a mut Wire) -> Session<'a> {
        let ms = self.timeout_ms();
        Session { wire, timeout: Duration::from_millis(ms.max(1)), timeout_ms: ms, host: &self.opts.host, on_bytes: self.on_bytes() }
    }

    /// Verbindet, liest die Begrüßung und meldet sich an (falls ein Benutzername gesetzt ist).
    /// Bei einem Fehler ist die Verbindung danach geschlossen.
    pub async fn connect(&self) -> Result<()> {
        if self.connected() {
            return Ok(());
        }
        let mut guard = self.wire.lock().await;
        if self.connected() {
            return Ok(());
        }
        let mut rx = self.close_tx.subscribe();
        let res = tokio::select! {
            biased;
            _ = rx.changed() => Err(Error::Nntp(closed_error())),
            r = self.connect_inner(&mut guard) => r,
        };
        match res {
            Ok(()) => {
                self.connected.store(true, Ordering::SeqCst);
                Ok(())
            }
            Err(e) => {
                *guard = None;
                self.connected.store(false, Ordering::SeqCst);
                Err(e)
            }
        }
    }

    async fn connect_inner(&self, slot: &mut Option<Wire>) -> Result<()> {
        *slot = None;
        let ms = self.timeout_ms();
        let wire = match timeout(Duration::from_millis(ms.max(1)), open_wire(&self.opts)).await {
            Err(_) => return Err(timeout_error(ms, &self.opts.host).into()),
            Ok(r) => r?,
        };
        let wire = slot.insert(wire);
        let mut s = self.session(wire);
        let greet = s.expect().await?;
        if greet.code != 200 && greet.code != 201 {
            // Ablehnung schon bei der Begrüßung hat nie mit dem Passwort zu tun – meist Verbindungslimit/Überlast
            if is_quota_text(&greet.text) {
                return Err(Error::Nntp(quota_rejection(greet.code, &greet.text)));
            }
            return Err(Error::Nntp(NntpError {
                code: greet.code,
                message: format!("Server hat die Verbindung nicht akzeptiert ({} {})", greet.code, greet.text),
                limit: greet.code == 400 || greet.code == 502,
                article: false,
                rejected: false,
            }));
        }
        if !self.opts.username.is_empty() {
            authenticate(&mut s, &self.opts).await?;
        }
        Ok(())
    }

    /// Holt den Rumpf eines Artikels (BODY) als rohe Bytes – Dot-Stuffing entfernt, CRLF
    /// erhalten, ohne den abschließenden Punkt. Die Message-ID darf mit oder ohne `<>` kommen.
    pub async fn body(&self, message_id: &str) -> Result<Vec<u8>> {
        let id = message_id.strip_prefix('<').unwrap_or(message_id);
        let id = id.strip_suffix('>').unwrap_or(id);
        if id.is_empty() || id.chars().any(|c| c == '<' || c == '>' || is_js_space(c)) {
            return Err(Error::Nntp(NntpError::new(0, format!("{INVALID_ID_PREFIX}{}", first_chars(message_id, 80))).for_article()));
        }
        let mut guard = self.wire.lock().await;
        let mut rx = self.close_tx.subscribe();
        if !self.connected() {
            return Err(not_connected());
        }
        let Some(wire) = guard.as_mut() else {
            return Err(not_connected());
        };
        let res = tokio::select! {
            biased;
            _ = rx.changed() => Err(OpError::Fatal(closed_error())),
            r = self.body_inner(wire, id) => r,
        };
        match res {
            Ok(b) => Ok(b),
            Err(OpError::Fatal(e)) => {
                *guard = None;
                self.connected.store(false, Ordering::SeqCst);
                Err(Error::Nntp(e))
            }
            Err(OpError::Soft(e)) => Err(e),
        }
    }

    async fn body_inner(&self, wire: &mut Wire, id: &str) -> std::result::Result<Vec<u8>, OpError> {
        let mut s = self.session(wire);
        let cmd = format!("BODY <{id}>");
        // Fehler bis zur Statuszeile betreffen die Verbindung, Fehler im Rumpf den Artikel
        s.write_line(&cmd).await.map_err(OpError::Fatal)?;
        let (mut code, mut text) = s.read_status().await.map_err(OpError::Fatal)?;
        if code == 480 {
            if self.opts.username.is_empty() {
                return Err(OpError::Soft(Error::Nntp(NntpError::new(
                    480,
                    "Server verlangt eine Anmeldung, aber kein Benutzername ist konfiguriert",
                ))));
            }
            authenticate(&mut s, &self.opts).await?;
            s.write_line(&cmd).await.map_err(OpError::Fatal)?;
            (code, text) = s.read_status().await.map_err(OpError::Fatal)?;
        }
        if code == 222 {
            return s.read_body().await.map_err(|e| OpError::Fatal(e.for_article()));
        }
        if code == 430 || code == 423 {
            return Err(OpError::Soft(Error::ArticleNotFound(ArticleNotFoundError { code, message_id: id.to_string() })));
        }
        if is_server_rejection(code) {
            // Ablehnung des Servers, nicht des Artikels: Server pausieren, Artikel nicht als fehlend zählen
            return Err(OpError::Soft(Error::Nntp(NntpError {
                code,
                message: format!("Server lehnt den Abruf ab ({code} {text})"),
                limit: is_body_connection_limit(&text),
                article: false,
                rejected: true,
            })));
        }
        Err(OpError::Soft(Error::Nntp(
            NntpError::new(code, format!("Unerwartete Serverantwort auf BODY ({code} {text})")).for_article(),
        )))
    }

    /// Kommando mit Nachmeldung, falls der Server erst jetzt eine Anmeldung verlangt (480).
    async fn command_auth(&self, s: &mut Session<'_>, cmd: &str) -> std::result::Result<Response, OpError> {
        let r = s.command(cmd).await.map_err(OpError::Fatal)?;
        if r.code != 480 || self.opts.username.is_empty() {
            return Ok(r);
        }
        authenticate(s, &self.opts).await?;
        s.command(cmd).await.map_err(OpError::Fatal)
    }

    /// Wählt eine Gruppe (GROUP). 411 = Gruppe gibt es auf dem Server nicht.
    pub async fn group(&self, name: &str) -> Result<GroupInfo> {
        if name.is_empty() || !name.bytes().all(|b| b.is_ascii_graphic()) {
            return Err(Error::Nntp(NntpError::new(411, "Ungültiger Gruppenname")));
        }
        let mut guard = self.wire.lock().await;
        let mut rx = self.close_tx.subscribe();
        let Some(wire) = guard.as_mut().filter(|_| self.connected()) else {
            return Err(not_connected());
        };
        let mut s = self.session(wire);
        let cmd = format!("GROUP {name}");
        let res = tokio::select! {
            biased;
            _ = rx.changed() => Err(OpError::Fatal(closed_error())),
            r = self.command_auth(&mut s, &cmd) => r,
        };
        let r = self.settle(&mut guard, res)?;
        if r.code == 211 {
            let mut n = r.text.split_whitespace().map(|x| x.parse::<u64>().ok());
            if let (Some(Some(count)), Some(Some(first)), Some(Some(last))) = (n.next(), n.next(), n.next()) {
                return Ok(GroupInfo { count, first, last });
            }
        }
        let message = if r.code == 411 {
            format!("Die Gruppe {name} gibt es auf dem Server nicht")
        } else {
            format!("Unerwartete Serverantwort auf GROUP ({} {})", r.code, r.text)
        };
        Err(Error::Nntp(NntpError::new(r.code, message)))
    }

    /// Artikel-Übersichten der gewählten Gruppe (XOVER, ersatzweise OVER), Zeile für Zeile.
    /// Gibt es im Bereich keine Artikel, kommt keine Zeile.
    pub async fn overview(&self, first: u64, last: u64, mut on_line: impl FnMut(&[u8]) + Send) -> Result<()> {
        let mut guard = self.wire.lock().await;
        let mut rx = self.close_tx.subscribe();
        let Some(wire) = guard.as_mut().filter(|_| self.connected()) else {
            return Err(not_connected());
        };
        let res = tokio::select! {
            biased;
            _ = rx.changed() => Err(OpError::Fatal(closed_error())),
            r = self.overview_inner(wire, first, last, &mut on_line) => r,
        };
        self.settle(&mut guard, res)
    }

    async fn overview_inner(&self, wire: &mut Wire, first: u64, last: u64, on_line: &mut (dyn FnMut(&[u8]) + Send)) -> std::result::Result<(), OpError> {
        let mut s = self.session(wire);
        let mut r = self.command_auth(&mut s, &format!("XOVER {first}-{last}")).await?;
        if matches!(r.code, 500 | 501 | 503) {
            r = self.command_auth(&mut s, &format!("OVER {first}-{last}")).await?;
        }
        match r.code {
            224 => s.read_lines(on_line).await.map_err(OpError::Fatal),
            // keine Artikel in diesem Bereich
            420 | 423 => Ok(()),
            c => Err(OpError::Soft(Error::Nntp(NntpError {
                limit: is_server_rejection(c) && is_body_connection_limit(&r.text),
                ..NntpError::new(c, format!("Unerwartete Serverantwort auf XOVER ({c} {})", r.text))
            }))),
        }
    }

    /// Ergebnis eines Vorgangs übernehmen; ein fataler Fehler schließt die Verbindung.
    fn settle<T>(&self, slot: &mut Option<Wire>, res: std::result::Result<T, OpError>) -> Result<T> {
        if matches!(res, Err(OpError::Fatal(_))) {
            *slot = None;
            self.connected.store(false, Ordering::SeqCst);
        }
        res.map_err(Error::from)
    }

    /// Meldet sich mit QUIT ab (Fehler werden ignoriert) und schließt die Verbindung.
    pub async fn quit(&self) {
        {
            let mut guard = self.wire.lock().await;
            let mut rx = self.close_tx.subscribe();
            if self.connected()
                && let Some(wire) = guard.as_mut()
            {
                let mut s = self.session(wire);
                tokio::select! {
                    biased;
                    _ = rx.changed() => {},
                    _ = s.command("QUIT") => {},
                }
            }
        }
        self.close();
    }

    /// Schließt die Verbindung sofort; ein laufender Vorgang endet mit „Verbindung geschlossen“.
    pub fn close(&self) {
        self.connected.store(false, Ordering::SeqCst);
        self.close_tx.send_modify(|v| *v = v.wrapping_add(1));
        if let Ok(mut g) = self.wire.try_lock() {
            *g = None;
        }
    }
}

/// Testet Verbindung und Anmeldung (Standard-Timeout 15 s). Wirft nie; das Ergebnis enthält
/// eine deutsche Meldung und die Latenz bis zur erfolgreichen Anmeldung.
pub async fn test_server(opts: NntpOptions) -> TestServerResult {
    let mut opts = opts;
    if opts.timeout_ms.is_none() {
        opts.timeout_ms = Some(15_000);
    }
    let with_auth = !opts.username.is_empty();
    let conn = NntpConnection::new(opts);
    let t0 = Instant::now();
    match conn.connect().await {
        Ok(()) => {
            let latency_ms = u64::try_from(t0.elapsed().as_millis()).unwrap_or(u64::MAX);
            conn.quit().await;
            let auth = if with_auth { ", Anmeldung OK" } else { "" };
            TestServerResult { ok: true, message: format!("Verbindung erfolgreich ({latency_ms} ms{auth})"), latency_ms }
        }
        Err(e) => {
            conn.close();
            TestServerResult {
                ok: false,
                message: e.to_string(),
                latency_ms: u64::try_from(t0.elapsed().as_millis()).unwrap_or(u64::MAX),
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn statuszeilen() {
        assert_eq!(parse_status("200 hallo").unwrap(), (200, "hallo".to_string()));
        assert_eq!(parse_status("205").unwrap(), (205, String::new()));
        assert_eq!(parse_status("281\tok").unwrap(), (281, "ok".to_string()));
        assert_eq!(parse_status("200\u{3000}x").unwrap(), (200, "x".to_string()));
        assert!(parse_status("20 x").unwrap_err().message.starts_with("Ungültige Serverantwort: 20 x"));
        assert!(parse_status("2000 x").is_err());
        assert!(parse_status("").is_err());
        let long = "x".repeat(200);
        assert_eq!(parse_status(&long).unwrap_err().message, format!("Ungültige Serverantwort: {}", "x".repeat(80)));
    }

    #[test]
    fn body_ablehnung_des_servers() {
        for c in [400, 403, 481, 482, 502] {
            assert!(is_server_rejection(c), "{c}");
        }
        for c in [222, 430, 423, 480, 500, 501] {
            assert!(!is_server_rejection(c), "{c}");
        }
        assert!(!is_body_connection_limit("Download quota exceeded"));
        assert!(!is_connection_limit(502, "Download quota exceeded"));
        assert!(!is_connection_limit(481, "Account expired"));
        assert!(!is_connection_limit(400, "Traffic limit reached"));
        assert!(!is_body_connection_limit("download limit reached"));
        assert!(is_body_connection_limit("Too many connections"));
        assert!(is_body_connection_limit("account already logged in"));
    }

    #[test]
    fn verbindungslimit_erkennung() {
        assert!(is_connection_limit(400, ""));
        assert!(is_connection_limit(502, "Too Many Connections"));
        assert!(is_connection_limit(481, "Max sessions EXCEEDED"));
        assert!(is_connection_limit(482, "account already logged in"));
        assert!(!is_connection_limit(481, "Authentication failed"));
        assert!(!is_connection_limit(502, "Access denied"));
    }

    #[test]
    fn timeout_meldung_rundet_wie_js() {
        assert!(timeout_error(250, "h").message.contains("(0 s ohne Antwort von h)"));
        assert!(timeout_error(1500, "h").message.contains("(2 s"));
        assert!(timeout_error(60_000, "h").message.contains("(60 s"));
    }

    #[test]
    fn fehler_klassen() {
        let e: Error = ArticleNotFoundError { code: 430, message_id: "a@b".into() }.into();
        assert_eq!(e.to_string(), "Artikel nicht gefunden: <a@b>");
        assert!(e.is_not_found());
        assert_eq!(e.code(), 430);
        let e: Error = NntpError { code: 482, message: "x".into(), limit: true, article: false, rejected: false }.into();
        assert!(e.is_limit());
        assert!(!e.is_article_error());
        let e: Error = NntpError::new(500, "y").for_article().into();
        assert!(e.is_article_error() && !e.is_limit());
        assert_eq!(e.to_string(), "y");
    }
}
