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

/// Stellt das Fensterprofil auf das gewählte Design ein ("auto" | "light" | "dark"), solange kein Fenster offen ist.
/// Edge und Chrome beachten bei `--app`-Fenstern die `theme-color` der Seite nicht: Titelleiste und Fensterknöpfe
/// richten sich nur nach dem Profil. Gibt zurück, ob etwas geändert wurde.
pub fn set_profile_theme(profile: &Path, theme: &str) -> bool {
    if profile_in_use(profile) {
        return false;
    }
    let file = profile.join("Default").join("Preferences");
    let mut prefs = match std::fs::read_to_string(&file) {
        Ok(text) => match serde_json::from_str::<serde_json::Value>(&text) {
            Ok(v) if v.is_object() => v,
            _ => return false, // unbekannter Inhalt: dem Browser überlassen
        },
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => serde_json::json!({}),
        Err(_) => return false,
    };
    let scheme = match theme {
        "light" => 1,
        "dark" => 2,
        _ => 0,
    };
    let mut changed = false;
    // color_scheme2 ist der neuere Name (Chrome gleicht ihn zwischen Geräten ab)
    for key in ["color_scheme", "color_scheme2"] {
        let cur = prefs["browser"]["theme"][key].as_i64().unwrap_or(0);
        if cur != scheme {
            if !prefs["browser"].is_object() {
                prefs["browser"] = serde_json::json!({});
            }
            if !prefs["browser"]["theme"].is_object() {
                prefs["browser"]["theme"] = serde_json::json!({});
            }
            prefs["browser"]["theme"][key] = scheme.into();
            changed = true;
        }
    }
    changed && nb_core::config::write_text_atomic(&file, &prefs.to_string()).is_ok()
}

/// Browser für das App-Fenster: Programm und das Browserprofil, das es benutzen soll.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WindowBrowser {
    pub exe: PathBuf,
    pub profile: PathBuf,
}

/// Browser im PATH (Linux/macOS), in dieser Reihenfolge.
#[cfg_attr(windows, allow(dead_code))]
pub const UNIX_BROWSERS: [&str; 6] = ["chromium", "chromium-browser", "google-chrome", "google-chrome-stable", "microsoft-edge", "brave-browser"];

/// Browser als Flatpak (z. B. Bazzite, Fedora Silverblue, Steam Deck): App-IDs in dieser Reihenfolge.
#[cfg_attr(windows, allow(dead_code))]
pub const FLATPAK_BROWSERS: [&str; 5] = [
    "com.google.Chrome",
    "org.chromium.Chromium",
    "com.microsoft.Edge",
    "com.brave.Browser",
    "io.github.ungoogled_software.ungoogled_chromium",
];

/// Sucht unter Linux/macOS einen Chromium-Browser: zuerst im PATH, dann als Flatpak
/// (Startskript unter `flatpak/exports/bin` des Benutzers bzw. des Systems).
/// Ein Flatpak-Browser darf in der Sandbox nicht in `~/.config/neobinz` schreiben; sein Fensterprofil
/// liegt deshalb im eigenen Datenordner der App: `~/.var/app/<ID>/data/neobinz-fenster`.
#[cfg_attr(windows, allow(dead_code))]
pub fn find_unix_browser(
    path_dirs: &[PathBuf],
    home: Option<&Path>,
    data_home: Option<&Path>,
    default_profile: &Path,
    is_file: impl Fn(&Path) -> bool,
) -> Option<WindowBrowser> {
    for d in path_dirs {
        for n in UNIX_BROWSERS {
            let exe = d.join(n);
            if is_file(&exe) {
                return Some(WindowBrowser { exe, profile: default_profile.to_path_buf() });
            }
        }
    }
    let home = home?;
    let user_data = data_home.map(Path::to_path_buf).unwrap_or_else(|| home.join(".local").join("share"));
    let export_dirs = [user_data.join("flatpak").join("exports").join("bin"), PathBuf::from("/var/lib/flatpak/exports/bin")];
    for id in FLATPAK_BROWSERS {
        for d in &export_dirs {
            let exe = d.join(id);
            if is_file(&exe) {
                let profile = home.join(".var").join("app").join(id).join("data").join("neobinz-fenster");
                return Some(WindowBrowser { exe, profile });
            }
        }
    }
    None
}

/// Öffnet die Oberfläche als App-Fenster (Edge/Chrome/Chromium/Brave, unter Linux auch als Flatpak),
/// sonst im Standardbrowser.
pub fn open_window(url: &str, profile: &Path, theme: &str) {
    #[cfg(windows)]
    let found = {
        let mut candidates: Vec<PathBuf> = vec![];
        for var in ["ProgramFiles(x86)", "ProgramFiles", "LOCALAPPDATA"] {
            if let Some(p) = std::env::var_os(var) {
                let p = PathBuf::from(p);
                candidates.push(p.join("Microsoft").join("Edge").join("Application").join("msedge.exe"));
                candidates.push(p.join("Google").join("Chrome").join("Application").join("chrome.exe"));
                candidates.push(p.join("Chromium").join("Application").join("chrome.exe"));
                candidates.push(p.join("BraveSoftware").join("Brave-Browser").join("Application").join("brave.exe"));
            }
        }
        candidates.into_iter().find(|c| c.is_file()).map(|exe| WindowBrowser { exe, profile: profile.to_path_buf() })
    };
    #[cfg(not(windows))]
    let found = {
        let path: Vec<PathBuf> = std::env::split_paths(&std::env::var_os("PATH").unwrap_or_default()).collect();
        let home = std::env::var_os("HOME").filter(|h| !h.is_empty()).map(PathBuf::from);
        let data_home = std::env::var_os("XDG_DATA_HOME").filter(|h| !h.is_empty()).map(PathBuf::from);
        find_unix_browser(&path, home.as_deref(), data_home.as_deref(), profile, |p| p.is_file())
    };
    let app_url = format!("{}/?app=1", url.trim_end_matches('/'));
    let res = match found {
        Some(b) => {
            let _ = std::fs::create_dir_all(&b.profile);
            tidy_window_profile(&b.profile);
            set_profile_theme(&b.profile, theme);
            spawn_detached(&b.exe, &window_args(&app_url, &b.profile))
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
mod browser_tests {
    use super::*;
    use std::collections::HashSet;

    fn exists(files: &[PathBuf]) -> impl Fn(&Path) -> bool {
        let set: HashSet<PathBuf> = files.iter().cloned().collect();
        move |p: &Path| set.contains(p)
    }

    #[test]
    fn path_browser_wins_and_uses_default_profile() {
        let (home, prof) = (PathBuf::from("/home/u"), PathBuf::from("/home/u/.config/neobinz/fenster"));
        let files = [PathBuf::from("/usr/bin/google-chrome"), PathBuf::from("/var/lib/flatpak/exports/bin/org.chromium.Chromium")];
        let b = find_unix_browser(&[PathBuf::from("/usr/local/bin"), PathBuf::from("/usr/bin")], Some(&home), None, &prof, exists(&files)).unwrap();
        assert_eq!(b, WindowBrowser { exe: PathBuf::from("/usr/bin/google-chrome"), profile: prof });
    }

    #[test]
    fn flatpak_system_and_user_with_profile_in_app_data() {
        let (home, prof) = (PathBuf::from("/home/u"), PathBuf::from("/home/u/.config/neobinz/fenster"));
        let sys = [PathBuf::from("/var/lib/flatpak/exports/bin/org.chromium.Chromium")];
        let b = find_unix_browser(&[PathBuf::from("/usr/bin")], Some(&home), None, &prof, exists(&sys)).unwrap();
        assert_eq!(b.exe, sys[0]);
        assert_eq!(b.profile, home.join(".var/app/org.chromium.Chromium/data/neobinz-fenster"));
        // Chrome des Benutzers (eigenes XDG_DATA_HOME) geht vor Chromium des Systems
        let user = PathBuf::from("/daten/flatpak/exports/bin/com.google.Chrome");
        let b = find_unix_browser(&[], Some(&home), Some(Path::new("/daten")), &prof, exists(&[user.clone(), sys[0].clone()])).unwrap();
        assert_eq!(b.exe, user);
        assert_eq!(b.profile, home.join(".var/app/com.google.Chrome/data/neobinz-fenster"));
        let u2 = home.join(".local/share/flatpak/exports/bin/com.brave.Browser");
        assert_eq!(find_unix_browser(&[], Some(&home), None, &prof, exists(std::slice::from_ref(&u2))).unwrap().exe, u2);
    }

    #[test]
    fn nothing_found_or_no_home() {
        let prof = PathBuf::from("/p");
        assert_eq!(find_unix_browser(&[PathBuf::from("/usr/bin")], Some(Path::new("/home/u")), None, &prof, |_| false), None);
        let sys = [PathBuf::from("/var/lib/flatpak/exports/bin/com.google.Chrome")];
        assert_eq!(find_unix_browser(&[], None, None, &prof, exists(&sys)), None);
    }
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
        assert!(!set_profile_theme(d.path(), "dark"));
        assert!(d.path().join("component_crx_cache/a/big.crx").is_file());
    }

    #[test]
    fn title_bar_follows_the_theme() {
        let d = profile();
        let file = d.path().join("Default/Preferences");
        let scheme = || {
            let v: serde_json::Value = serde_json::from_str(&fs::read_to_string(&file).unwrap()).unwrap();
            (v["browser"]["theme"]["color_scheme"].as_i64(), v["browser"]["theme"]["color_scheme2"].as_i64(), v["browser"]["x"].as_i64())
        };
        fs::write(&file, r#"{"browser":{"x":7}}"#).unwrap();
        assert!(!set_profile_theme(d.path(), "auto"), "nichts zu tun");
        assert!(set_profile_theme(d.path(), "dark"));
        assert_eq!(scheme(), (Some(2), Some(2), Some(7)), "andere Einstellungen bleiben");
        assert!(!set_profile_theme(d.path(), "dark"));
        assert!(set_profile_theme(d.path(), "light"));
        assert_eq!(scheme().0, Some(1));
        assert!(set_profile_theme(d.path(), "auto"));
        assert_eq!(scheme().0, Some(0));
        // beschädigte Datei bleibt unangetastet, fehlende wird angelegt
        fs::write(&file, "{kaputt").unwrap();
        assert!(!set_profile_theme(d.path(), "dark"));
        assert_eq!(fs::read_to_string(&file).unwrap(), "{kaputt");
        fs::remove_dir_all(d.path().join("Default")).unwrap();
        assert!(set_profile_theme(d.path(), "dark"));
        assert_eq!(scheme().0, Some(2));
    }

    #[test]
    fn args_disable_component_downloads() {
        let a = window_args("http://127.0.0.1:6790/?app=1", Path::new("/p"));
        assert!(a.contains(&"--disable-component-update".to_string()));
        assert!(a.iter().any(|x| x == "--app=http://127.0.0.1:6790/?app=1"));
    }
}
