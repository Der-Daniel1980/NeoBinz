//! Abbruch-Signal für laufende Nachbearbeitungen.
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};

use tokio::sync::Notify;

#[derive(Default)]
struct Inner {
    flag: AtomicBool,
    notify: Notify,
}

/// Teilbares Abbruch-Flag. `cancel()` beendet laufende Werkzeuge (Prozess wird beendet).
#[derive(Clone, Default)]
pub struct CancelFlag(Arc<Inner>);

impl std::fmt::Debug for CancelFlag {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_tuple("CancelFlag").field(&self.is_cancelled()).finish()
    }
}

impl CancelFlag {
    /// Neues, nicht ausgelöstes Flag.
    pub fn new() -> Self {
        Self::default()
    }

    /// Löst den Abbruch aus.
    pub fn cancel(&self) {
        self.0.flag.store(true, Ordering::SeqCst);
        self.0.notify.notify_waiters();
    }

    /// true, wenn abgebrochen wurde.
    pub fn is_cancelled(&self) -> bool {
        self.0.flag.load(Ordering::SeqCst)
    }

    /// Wartet, bis abgebrochen wird.
    pub async fn cancelled(&self) {
        loop {
            let n = self.0.notify.notified();
            tokio::pin!(n);
            n.as_mut().enable();
            if self.is_cancelled() {
                return;
            }
            n.await;
        }
    }
}
