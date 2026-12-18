//! Mock-NNTP-Server für Tests (Port von tests/helpers/mock-nntp.ts), optional mit TLS
//! (selbstsigniertes Zertifikat, zur Testzeit mit rcgen erzeugt), sowie `make_test_release`
//! (Port von tests/helpers/make-nzb.ts).
#![allow(dead_code)]

use std::collections::HashMap;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use nb_nzb::{NzbDocument, NzbFile, NzbSegment, YencEncodeOptions, encode_yenc, serialize_nzb};
use rand::RngCore;
use tokio::io::{AsyncBufReadExt, AsyncRead, AsyncWrite, AsyncWriteExt, BufReader, WriteHalf};
use tokio::net::TcpListener;
use tokio::task::JoinHandle;

#[derive(Default, Clone)]
pub struct MockOptions {
    /// messageId (ohne <>) -> roher Artikelrumpf (bereits yEnc-kodiert, NICHT dot-gestuffed)
    pub articles: HashMap<String, Vec<u8>>,
    pub username: Option<String>,
    pub password: Option<String>,
    /// TLS mit selbstsigniertem Zertifikat (localhost, 127.0.0.1)
    pub tls: bool,
    pub latency_ms: u64,
    pub drop_after_bytes: Option<usize>,
    /// Antworten in Stücken dieser Größe schreiben (0 = am Stück)
    pub chunk_size: usize,
    /// auf BODY nie antworten (Timeout-Test)
    pub hang_on_body: bool,
    /// höchstens so viele angemeldete Verbindungen; weitere bekommen limit_text (Standard: 502 ohne Hinweis)
    pub max_connections: Option<usize>,
    pub limit_text: Option<String>,
    /// statt "200 mock NNTP ready" (z. B. "400 too many connections")
    pub greeting: Option<String>,
}

#[derive(Default)]
pub struct Stats {
    pub body_requests: AtomicUsize,
    pub connections: AtomicUsize,
    pub auth_attempts: AtomicUsize,
    pub limit_rejects: AtomicUsize,
}

impl Stats {
    pub fn body_requests(&self) -> usize {
        self.body_requests.load(Ordering::SeqCst)
    }
}

struct Shared {
    opts: MockOptions,
    stats: Arc<Stats>,
    authed_count: AtomicUsize,
}

pub struct MockNntp {
    pub port: u16,
    pub stats: Arc<Stats>,
    listener: Mutex<Option<JoinHandle<()>>>,
    conns: Arc<Mutex<Vec<JoinHandle<()>>>>,
}

impl MockNntp {
    /// Schließt den Listener und alle offenen Verbindungen.
    pub async fn close(&self) {
        let listener = self.listener.lock().unwrap().take();
        if let Some(h) = listener {
            h.abort();
            let _ = h.await;
        }
        let conns: Vec<_> = std::mem::take(&mut *self.conns.lock().unwrap());
        for h in &conns {
            h.abort();
        }
        for h in conns {
            let _ = h.await;
        }
    }
}

/// Dot-Stuffing: Zeilen, die mit '.' beginnen, bekommen einen zusätzlichen Punkt. Stellt abschließendes CRLF sicher.
pub fn dot_stuff(raw: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(raw.len() + raw.len() / 64 + 2);
    let mut at_line_start = true;
    for &b in raw {
        if at_line_start && b == b'.' {
            out.push(b'.');
        }
        out.push(b);
        at_line_start = b == b'\n';
    }
    if !out.is_empty() && out.last() != Some(&b'\n') {
        out.extend_from_slice(b"\r\n");
    }
    out
}

fn tls_acceptor() -> tokio_rustls::TlsAcceptor {
    use rustls::pki_types::{PrivateKeyDer, PrivatePkcs8KeyDer};
    let ck = rcgen::generate_simple_self_signed(vec!["localhost".to_string(), "127.0.0.1".to_string()]).unwrap();
    let cert = ck.cert.der().clone();
    let key = PrivateKeyDer::Pkcs8(PrivatePkcs8KeyDer::from(ck.key_pair.serialize_der()));
    #[allow(deprecated)] // ring ohne Post-Quanten-Kex, für den Test egal
    let provider = Arc::new(rustls::crypto::ring::default_provider());
    let cfg = rustls::ServerConfig::builder_with_provider(provider)
        .with_safe_default_protocol_versions()
        .unwrap()
        .with_no_client_auth()
        .with_single_cert(vec![cert], key)
        .unwrap();
    tokio_rustls::TlsAcceptor::from(Arc::new(cfg))
}

pub async fn start_mock_nntp(opts: MockOptions) -> MockNntp {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let stats = Arc::new(Stats::default());
    let acceptor = if opts.tls { Some(tls_acceptor()) } else { None };
    let shared = Arc::new(Shared { opts, stats: stats.clone(), authed_count: AtomicUsize::new(0) });
    let conns: Arc<Mutex<Vec<JoinHandle<()>>>> = Arc::new(Mutex::new(Vec::new()));
    let conns2 = conns.clone();
    let handle = tokio::spawn(async move {
        loop {
            let Ok((sock, _)) = listener.accept().await else { continue };
            let _ = sock.set_nodelay(true);
            shared.stats.connections.fetch_add(1, Ordering::SeqCst);
            let shared = shared.clone();
            let acceptor = acceptor.clone();
            let h = tokio::spawn(async move {
                match acceptor {
                    Some(acc) => {
                        if let Ok(tls) = acc.accept(sock).await {
                            serve(tls, shared).await;
                        }
                    }
                    None => serve(sock, shared).await,
                }
            });
            conns2.lock().unwrap().push(h);
        }
    });
    MockNntp { port, stats, listener: Mutex::new(Some(handle)), conns }
}

struct Writer<S> {
    wr: WriteHalf<S>,
    sent: usize,
    dropped: bool,
    drop_after: Option<usize>,
    chunk: usize,
}

impl<S: AsyncRead + AsyncWrite> Writer<S> {
    /// false = Verbindung soll beendet werden
    async fn write(&mut self, data: &[u8]) -> bool {
        if self.dropped {
            return false;
        }
        let mut b = data;
        if let Some(d) = self.drop_after
            && self.sent + b.len() > d
        {
            b = &b[..d.saturating_sub(self.sent)];
            self.dropped = true;
        }
        let step = if self.chunk > 0 { self.chunk } else { b.len().max(1) };
        for c in b.chunks(step) {
            if self.wr.write_all(c).await.is_err() || self.wr.flush().await.is_err() {
                return false;
            }
            if self.chunk > 0 {
                tokio::time::sleep(Duration::from_millis(1)).await;
            }
        }
        self.sent += b.len();
        !self.dropped
    }
}

/// Zählt angemeldete Verbindungen; beim Ende der Verbindung wieder abziehen.
struct AuthedGuard(Arc<Shared>);

impl Drop for AuthedGuard {
    fn drop(&mut self) {
        self.0.authed_count.fetch_sub(1, Ordering::SeqCst);
    }
}

async fn serve<S: AsyncRead + AsyncWrite + Send + Unpin>(stream: S, shared: Arc<Shared>) {
    let opts = &shared.opts;
    let need_auth = opts.username.is_some();
    let (rd, wr) = tokio::io::split(stream);
    let mut reader = BufReader::new(rd);
    let mut w = Writer { wr, sent: 0, dropped: false, drop_after: opts.drop_after_bytes, chunk: opts.chunk_size };
    let mut authed = !need_auth;
    let mut _authed_guard: Option<AuthedGuard> = None;
    let mut pending_user: Option<String> = None;

    let greeting = format!("{}\r\n", opts.greeting.as_deref().unwrap_or("200 mock NNTP ready"));
    if !w.write(greeting.as_bytes()).await {
        return;
    }
    let mut raw = Vec::new();
    loop {
        raw.clear();
        match reader.read_until(b'\n', &mut raw).await {
            Ok(0) | Err(_) => return,
            Ok(_) => {}
        }
        if raw.last() == Some(&b'\n') {
            raw.pop();
        }
        if raw.last() == Some(&b'\r') {
            raw.pop();
        }
        let line: String = raw.iter().map(|&b| b as char).collect();
        let upper = line.to_uppercase();
        if upper.starts_with("AUTHINFO USER ") {
            pending_user = Some(line[14..].to_string());
            if !need_auth {
                authed = true;
                if !w.write(b"281 Authentication accepted\r\n").await {
                    return;
                }
                continue;
            }
            if !w.write(b"381 Password required\r\n").await {
                return;
            }
        } else if upper.starts_with("AUTHINFO PASS ") {
            shared.stats.auth_attempts.fetch_add(1, Ordering::SeqCst);
            if let Some(max) = opts.max_connections
                && shared.authed_count.load(Ordering::SeqCst) >= max
            {
                shared.stats.limit_rejects.fetch_add(1, Ordering::SeqCst);
                let t = format!("{}\r\n", opts.limit_text.as_deref().unwrap_or("502 Access denied"));
                let _ = w.write(t.as_bytes()).await;
                return;
            }
            if pending_user.as_deref() == opts.username.as_deref() && Some(&line[14..]) == opts.password.as_deref() {
                authed = true;
                if _authed_guard.is_none() {
                    shared.authed_count.fetch_add(1, Ordering::SeqCst);
                    _authed_guard = Some(AuthedGuard(shared.clone()));
                }
                if !w.write(b"281 Authentication accepted\r\n").await {
                    return;
                }
            } else if !w.write(b"481 Authentication failed\r\n").await {
                return;
            }
        } else if upper.starts_with("BODY ") {
            if !authed {
                if !w.write(b"480 Authentication required\r\n").await {
                    return;
                }
                continue;
            }
            shared.stats.body_requests.fetch_add(1, Ordering::SeqCst);
            if opts.hang_on_body {
                continue;
            }
            if opts.latency_ms > 0 {
                tokio::time::sleep(Duration::from_millis(opts.latency_ms)).await;
            }
            let id = line[5..].trim();
            let id = id.strip_prefix('<').unwrap_or(id);
            let id = id.strip_suffix('>').unwrap_or(id);
            let Some(art) = opts.articles.get(id) else {
                if !w.write(b"430 No such article\r\n").await {
                    return;
                }
                continue;
            };
            let head = format!("222 0 <{id}> body follows\r\n");
            if !w.write(head.as_bytes()).await || !w.write(&dot_stuff(art)).await || !w.write(b".\r\n").await {
                return;
            }
        } else if upper == "QUIT" {
            let _ = w.write(b"205 Bye\r\n").await;
            let _ = w.wr.shutdown().await;
            return;
        } else if !w.write(b"500 Unknown command\r\n").await {
            return;
        }
    }
}

fn random_hex(n: usize) -> String {
    let mut b = vec![0u8; n];
    rand::rng().fill_bytes(&mut b);
    hex::encode(b)
}

pub fn random_bytes(n: usize) -> Vec<u8> {
    let mut v = vec![0u8; n];
    rand::rng().fill_bytes(&mut v);
    v
}

/// Port von makeTestRelease: Dateien in yEnc-Segmente zerlegen, NZB-XML und Artikel liefern.
pub fn make_test_release(
    files: &[(&str, Vec<u8>)],
    segment_size: usize,
    obfuscate: bool,
) -> (String, HashMap<String, Vec<u8>>) {
    let poster = "tester <tester@example.com>";
    let group = "alt.binaries.test";
    let mut articles = HashMap::new();
    let mut nzb_files = Vec::new();
    for (name, data) in files {
        let wire_name = if obfuscate { random_hex(16) } else { name.to_string() };
        let total = data.len().div_ceil(segment_size).max(1);
        let mut segments = Vec::new();
        for i in 0..total {
            let begin = i * segment_size;
            let slice = &data[begin..data.len().min(begin + segment_size)];
            let article = encode_yenc(
                slice,
                &YencEncodeOptions {
                    name: wire_name.clone(),
                    file_size: data.len() as u64,
                    part: Some(i as u32 + 1),
                    total: Some(total as u32),
                    begin: Some(begin as u64 + 1),
                    line_length: None,
                },
            );
            let message_id = format!("{}@test.local", random_hex(10));
            segments.push(NzbSegment { number: i as u32 + 1, bytes: article.len() as u64, message_id: message_id.clone() });
            articles.insert(message_id, article);
        }
        let subject = if obfuscate { random_hex(12) } else { format!("[test] - \"{name}\" yEnc (1/{total})") };
        nzb_files.push(NzbFile {
            subject,
            poster: poster.to_string(),
            date: 1_700_000_000,
            groups: vec![group.to_string()],
            segments,
        });
    }
    let doc = NzbDocument { meta: Vec::new(), files: nzb_files };
    (serialize_nzb(&doc), articles)
}
