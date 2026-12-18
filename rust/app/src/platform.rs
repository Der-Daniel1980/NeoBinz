//! Betriebssystem-Helfer: Prozesse ohne Konsolenfenster starten, App-Fenster öffnen,
//! vorhandenes Fenster nach vorne holen, Meldungsfenster, Prozess-Prüfung.
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

/// Startet ein Programm losgelöst (unter Windows ohne Konsolenfenster).
pub fn spawn_detached(cmd: impl AsRef<std::ffi::OsStr>, args: &[String]) -> std::io::Result<()> {
    let mut c = Command::new(cmd);
    c.args(args).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        const DETACHED_PROCESS: u32 = 0x0000_0008;
        const CREATE_NEW_PROCESS_GROUP: u32 = 0x0000_0200;
        c.creation_flags(CREATE_NO_WINDOW | DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP);
    }
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        c.process_group(0);
    }
    c.spawn().map(|_| ())
}

/// Startoptionen für das App-Fenster. Die beiden `--disable-…`-Schalter verhindern, dass Edge/Chrome
/// in das eigene Profil Zusatzkomponenten lädt (Wallet, Shopping, Filterlisten, Modelle – mehrere 100 MB).
pub fn window_args(app_url: &str, profile: &Path) -> Vec<String> {
    vec![
        format!("--app={app_url}"),
        format!("--user-data-dir={}", profile.display()),
        "--no-first-run".into(),
        "--no-default-browser-check".into(),
        "--disable-component-update".into(),
        "--disable-background-networking".into(),
        "--disk-cache-size=33554432".into(),
        "--window-size=1200,800".into(),
    ]
}

/// Ist das Fensterprofil gerade von einem laufenden Browser belegt?
fn profile_in_use(profile: &Path) -> bool {
    #[cfg(windows)]
    {
        // Chromium hält „lockfile“ ohne Löschfreigabe offen, solange es läuft
        match std::fs::remove_file(profile.join("lockfile")) {
            Ok(()) => false,
            Err(e) => e.kind() != std::io::ErrorKind::NotFound,
        }
    }
    #[cfg(not(windows))]
    {
        std::fs::symlink_metadata(profile.join("SingletonLock")).is_ok()
    }
}

/// Räumt das Fensterprofil auf, solange kein Fenster offen ist: Nur „Default“ (Fenstergröße,
/// Einstellungen) und die Dateien der obersten Ebene bleiben, alle anderen Ordner sind
/// heruntergeladene Browser-Komponenten und Zwischenspeicher, die der Browser bei Bedarf neu anlegt.
/// Gibt die Zahl der gelöschten Ordner zurück.
pub fn tidy_window_profile(profile: &Path) -> usize {
    if !profile.is_dir() || profile_in_use(profile) {
        return 0;
    }
    let Ok(rd) = std::fs::read_dir(profile) else { return 0 };
    let mut n = 0;
    for e in rd.flatten() {
        let keep = e.file_name().to_string_lossy().eq_ignore_ascii_case("Default");
        if !keep && e.file_type().is_ok_and(|t| t.is_dir()) && std::fs::remove_dir_all(e.path()).is_ok() {
            n += 1;
        }
    }
    if let Ok(rd) = std::fs::read_dir(profile.join("Default")) {
        for e in rd.flatten() {
            let name = e.file_name().to_string_lossy().to_lowercase();
            if matches!(name.as_str(), "cache" | "code cache" | "gpucache" | "dawngraphitecache" | "dawnwebgpucache") {
                let _ = std::fs::remove_dir_all(e.path());
            }
        }
    }
    n
}

/// Öffnet die Oberfläche als App-Fenster (Edge/Chrome/Chromium/Brave), sonst im Standardbrowser.
pub fn open_window(url: &str, profile: &Path) {
    let mut candidates: Vec<PathBuf> = vec![];
    #[cfg(windows)]
    {
        for var in ["ProgramFiles(x86)", "ProgramFiles", "LOCALAPPDATA"] {
            if let Some(p) = std::env::var_os(var) {
                let p = PathBuf::from(p);
                candidates.push(p.join("Microsoft").join("Edge").join("Application").join("msedge.exe"));
                candidates.push(p.join("Google").join("Chrome").join("Application").join("chrome.exe"));
                candidates.push(p.join("Chromium").join("Application").join("chrome.exe"));
                candidates.push(p.join("BraveSoftware").join("Brave-Browser").join("Application").join("brave.exe"));
            }
        }
    }
    #[cfg(not(windows))]
    {
        let path = std::env::var_os("PATH").unwrap_or_default();
        for d in std::env::split_paths(&path) {
            for n in ["chromium", "chromium-browser", "google-chrome", "google-chrome-stable", "microsoft-edge", "brave-browser"] {
                candidates.push(d.join(n));
            }
        }
    }
    let app_url = format!("{}/?app=1", url.trim_end_matches('/'));
    let res = match candidates.iter().find(|c| c.is_file()) {
        Some(b) => {
            tidy_window_profile(profile);
            spawn_detached(b, &window_args(&app_url, profile))
        }
        None if cfg!(windows) => spawn_detached("cmd.exe", &["/c".into(), "start".into(), String::new(), url.to_string()]),
        None => spawn_detached(if cfg!(target_os = "macos") { "open" } else { "xdg-open" }, &[url.to_string()]),
    };
    if res.is_err() {
        eprintln!("Bitte im Browser öffnen: {url}");
    }
}

/// Lebt der Prozess mit dieser PID noch?
pub fn pid_alive(pid: u32) -> bool {
    if pid == 0 || pid == std::process::id() {
        return false;
    }
    #[cfg(unix)]
    unsafe {
        if libc::kill(pid as i32, 0) == 0 {
            return true;
        }
        std::io::Error::last_os_error().raw_os_error() == Some(libc::EPERM)
    }
    #[cfg(windows)]
    unsafe {
        use windows_sys::Win32::Foundation::{CloseHandle, STILL_ACTIVE};
        use windows_sys::Win32::System::Threading::{GetExitCodeProcess, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION};
        let h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
        if h.is_null() {
            // Zugriff verweigert heißt: der Prozess existiert
            return std::io::Error::last_os_error().raw_os_error() == Some(5);
        }
        let mut code: u32 = 0;
        let ok = GetExitCodeProcess(h, &mut code) != 0;
        CloseHandle(h);
        ok && code == STILL_ACTIVE as u32
    }
}

/// Fehlermeldung als Fenster (Windows) bzw. auf stderr.
pub fn message_box(text: &str) {
    eprintln!("{text}");
    #[cfg(windows)]
    unsafe {
        use windows_sys::Win32::UI::WindowsAndMessaging::{MessageBoxW, MB_ICONERROR, MB_OK};
        let w = |s: &str| s.encode_utf16().chain(std::iter::once(0)).collect::<Vec<u16>>();
        let (t, c) = (w(text), w("NeoBinz"));
        MessageBoxW(std::ptr::null_mut(), t.as_ptr(), c.as_ptr(), MB_OK | MB_ICONERROR);
    }
}

/// Konsolenausgabe für Kommandozeilen-Aufrufe (Windows-GUI-Programm hängt sich an die Konsole).
pub fn attach_console() {
    #[cfg(windows)]
    unsafe {
        use windows_sys::Win32::System::Console::{AttachConsole, ATTACH_PARENT_PROCESS};
        AttachConsole(ATTACH_PARENT_PROCESS);
    }
}

/// Sucht das App-Fenster von NeoBinz (Titel „NeoBinz“, „… – NeoBinz“, „⏸ NeoBinz“ in Edge/Chrome)
/// und holt es nach vorne. Nur Windows; sonst false.
pub fn bring_window_to_front() -> bool {
    #[cfg(windows)]
    unsafe {
        use windows_sys::Win32::Foundation::{CloseHandle, HWND, LPARAM};
        use windows_sys::Win32::System::Threading::{OpenProcess, QueryFullProcessImageNameW, PROCESS_QUERY_LIMITED_INFORMATION};
        use windows_sys::Win32::UI::WindowsAndMessaging::{
            EnumWindows, GetWindowTextW, GetWindowThreadProcessId, IsIconic, IsWindowVisible, SetForegroundWindow, ShowWindow, SW_RESTORE,
        };
        unsafe extern "system" fn cb(h: HWND, l: LPARAM) -> i32 {
            unsafe {
                if IsWindowVisible(h) == 0 {
                    return 1;
                }
                let mut buf = [0u16; 256];
                let n = GetWindowTextW(h, buf.as_mut_ptr(), buf.len() as i32);
                let title = String::from_utf16_lossy(&buf[..n.max(0) as usize]);
                if title != "NeoBinz" && !title.ends_with(" \u{2013} NeoBinz") && title != "\u{23F8} NeoBinz" {
                    return 1;
                }
                let mut pid = 0u32;
                GetWindowThreadProcessId(h, &mut pid);
                let ph = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
                if ph.is_null() {
                    return 1;
                }
                let mut name = [0u16; 512];
                let mut len = name.len() as u32;
                let ok = QueryFullProcessImageNameW(ph, 0, name.as_mut_ptr(), &mut len) != 0;
                CloseHandle(ph);
                if !ok {
                    return 1;
                }
                let exe = String::from_utf16_lossy(&name[..len as usize]).to_lowercase();
                let base = exe.rsplit('\\').next().unwrap_or("").trim_end_matches(".exe").to_string();
                if !["msedge", "chrome", "brave", "chromium"].contains(&base.as_str()) {
                    return 1;
                }
                *(l as *mut HWND) = h;
                0
            }
        }
        let mut found: HWND = std::ptr::null_mut();
        EnumWindows(Some(cb), &mut found as *mut HWND as LPARAM);
        if found.is_null() {
            return false;
        }
        if IsIconic(found) != 0 {
            ShowWindow(found, SW_RESTORE);
        }
        SetForegroundWindow(found);
        true
    }
    #[cfg(not(windows))]
    false
}

#[cfg(test)]
mod window_profile_tests {
    use super::*;
    use std::fs;

    fn profile() -> tempfile::TempDir {
        let d = tempfile::tempdir().unwrap();
        for sub in ["Default/Cache/x", "Default/Local Storage", "component_crx_cache/a", "ProvenanceData/2025/b", "Edge Wallet/1"] {
            fs::create_dir_all(d.path().join(sub)).unwrap();
        }
        fs::write(d.path().join("Local State"), "{}").unwrap();
        fs::write(d.path().join("Default/Preferences"), "{}").unwrap();
        fs::write(d.path().join("component_crx_cache/a/big.crx"), vec![0u8; 1000]).unwrap();
        d
    }

    #[test]
    fn tidies_components_keeps_settings() {
        let d = profile();
        assert_eq!(tidy_window_profile(d.path()), 3);
        assert!(d.path().join("Local State").is_file());
        assert!(d.path().join("Default/Preferences").is_file());
        assert!(d.path().join("Default/Local Storage").is_dir());
        assert!(!d.path().join("Default/Cache").exists());
        assert!(!d.path().join("component_crx_cache").exists());
        assert!(!d.path().join("ProvenanceData").exists());
    }

    #[test]
    fn leaves_profile_alone_while_browser_runs() {
        let d = profile();
        #[cfg(windows)]
        let _lock = {
            use std::os::windows::fs::OpenOptionsExt;
            fs::OpenOptions::new().write(true).create(true).truncate(true).share_mode(1).open(d.path().join("lockfile")).unwrap()
        };
        #[cfg(not(windows))]
        std::os::unix::fs::symlink("host-123", d.path().join("SingletonLock")).unwrap();
        assert_eq!(tidy_window_profile(d.path()), 0);
        assert!(d.path().join("component_crx_cache/a/big.crx").is_file());
    }

    #[test]
    fn args_disable_component_downloads() {
        let a = window_args("http://127.0.0.1:6790/?app=1", Path::new("/p"));
        assert!(a.contains(&"--disable-component-update".to_string()));
        assert!(a.iter().any(|x| x == "--app=http://127.0.0.1:6790/?app=1"));
    }
}
