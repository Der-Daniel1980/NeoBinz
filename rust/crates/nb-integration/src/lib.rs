//! Systemintegration (Dateizuordnung, NZB-Monkey) und Übernahme von Alt.Binz-Einstellungen.
mod altbinz;
mod integration;

pub use altbinz::*;
pub use integration::*;

/// Fehler dieses Crates (nur Dateizugriffe; die Integrationsfunktionen liefern sonst lesbare Meldungen).
#[derive(Debug, thiserror::Error)]
pub enum Error {
    #[error("Datei konnte nicht gelesen oder geschrieben werden: {0}")]
    Io(#[from] std::io::Error),
}
