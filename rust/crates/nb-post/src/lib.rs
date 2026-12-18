//! Nachbearbeitung: Tools finden, par2 prüfen/reparieren, entpacken, aufräumen, Skript.
//! Dazu die Speicherplatz-Vorabprüfung ([`diskspace`]).
//!
//! Portiert aus `src/postprocess.ts` und `src/diskspace.ts`.
mod archive;
mod cancel;
pub mod diskspace;
mod find;
mod par2tool;
mod run;
mod script;
mod sys;
mod tool;

pub use archive::{ExtractAttempt, PctFn, extract_one, find_first_volumes, remove_escaping_entries, volumes_of};
pub use cancel::CancelFlag;
pub use find::find_tools;
pub use par2tool::{
    Par2Caps, Par2Env, Par2Mode, Par2Outcome, Par2State, build_par2_args, clear_par2_caps_cache, detect_par2_caps,
    interpret_par2, parse_caps,
};
pub use run::{PostHooks, PostProgress, all_verified_by_md5, run_post_process};
pub use script::split_command_line;
pub use sys::{available_parallelism, free_memory};
pub use tool::{LogFn, OutputFn, RunOpts, RunResult, ToolCommand, build_command, par2_progress_parser, percent_in, run_tool};

/// Fehler von nb-post.
#[derive(Debug, thiserror::Error)]
pub enum Error {
    #[error("{0}")]
    Io(#[from] std::io::Error),
    #[error("{0}")]
    Par2(#[from] nb_par2::Error),
    #[error("Hintergrundaufgabe fehlgeschlagen: {0}")]
    Task(String),
}
