//! NZB-Parser/-Serialisierer (nzb.ts) und yEnc-Dekoder/-Encoder (yenc.ts).
//!
//! Reine Rechenfunktionen ohne tokio: `parse_nzb`, `serialize_nzb`, `filename_from_subject`,
//! `decode_yenc`, `encode_yenc`.

mod js;
mod nzb;
mod yenc;

pub use nb_core::types::{NzbDocument, NzbFile, NzbSegment};
pub use nzb::{filename_from_subject, parse_nzb, serialize_nzb};
pub use yenc::{YencEncodeOptions, YencError, YencPart, decode_yenc, encode_yenc};

/// Fehler dieses Crates.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum Error {
    /// NZB ist ungültig; die Meldung beginnt immer mit „Ungültiges NZB“.
    #[error("{0}")]
    InvalidNzb(String),
    /// yEnc-Fehler (kein =ybegin).
    #[error(transparent)]
    Yenc(#[from] YencError),
}

/// Ergebnis-Typ dieses Crates.
pub type Result<T> = std::result::Result<T, Error>;
