//! HTTP-Client (rustls, ohne prozessweiten Crypto-Provider) und kleine Helfer.
use std::sync::Arc;
use std::time::Duration;

// ring statt aws-lc: kein CMake nötig; Post-Quanten-Schlüsseltausch fehlt dafür.
#[allow(deprecated)]
pub fn tls_config() -> rustls::ClientConfig {
    let mut roots = rustls::RootCertStore::empty();
    roots.extend(webpki_roots::TLS_SERVER_ROOTS.iter().cloned());
    rustls::ClientConfig::builder_with_provider(Arc::new(rustls::crypto::ring::default_provider()))
        .with_safe_default_protocol_versions()
        .expect("TLS-Versionen")
        .with_root_certificates(roots)
        .with_no_client_auth()
}

/// HTTP(S)-Client mit Zeitlimit; folgt Weiterleitungen.
pub fn client(timeout: Duration) -> reqwest::Client {
    reqwest::Client::builder()
        .use_preconfigured_tls(tls_config())
        .timeout(timeout)
        .user_agent(format!("NeoBinz/{}", crate::engine::VERSION))
        .build()
        .expect("HTTP-Client")
}

/// Client für die eigene lokale API (kein Proxy).
pub fn local_client(timeout: Duration) -> reqwest::Client {
    reqwest::Client::builder().use_preconfigured_tls(tls_config()).no_proxy().timeout(timeout).build().expect("HTTP-Client")
}

/// Dateiname aus Content-Disposition (filename*=UTF-8''… oder filename="…").
pub fn content_disposition_filename(cd: &str) -> Option<String> {
    let lower = cd.to_ascii_lowercase();
    let pos = lower.find("filename")?;
    let mut rest = &cd[pos + "filename".len()..];
    let star = rest.starts_with('*');
    if star {
        rest = &rest[1..];
    }
    let rest = rest.trim_start().strip_prefix('=')?.trim_start();
    let rest = if star {
        let l = rest.to_ascii_lowercase();
        if l.starts_with("utf-8''") { &rest[7..] } else { rest }
    } else {
        rest
    };
    let rest = rest.strip_prefix('"').unwrap_or(rest);
    let end = rest.find(['"', ';']).unwrap_or(rest.len());
    let raw = &rest[..end];
    if raw.is_empty() {
        return None;
    }
    Some(percent_encoding::percent_decode_str(raw).decode_utf8_lossy().into_owned())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn disposition() {
        assert_eq!(content_disposition_filename("attachment; filename=\"a b.nzb\"").as_deref(), Some("a b.nzb"));
        assert_eq!(content_disposition_filename("attachment; filename*=UTF-8''%C3%A4.nzb").as_deref(), Some("ä.nzb"));
        assert_eq!(content_disposition_filename("inline"), None);
    }
}
