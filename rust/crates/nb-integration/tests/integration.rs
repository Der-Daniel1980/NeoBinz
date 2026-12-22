//! Port von tests/integration.test.ts: Dateien und Links zuordnen, ohne echte Registry (Fake-Runner).
use nb_integration::*;
use std::sync::{Arc, Mutex};

// ---------------------------------------------------------------- Dateizuordnung

fn launcher() -> Launcher {
    Launcher { command: "/opt/neo binz/node".into(), args: vec!["/opt/neo binz/src/main.ts".into(), "--open".into()] }
}

#[test]
fn desktop_datei() {
    let d = build_desktop_file(&launcher());
    assert!(d.starts_with("[Desktop Entry]\n"));
    assert!(d.contains("\nExec=\"/opt/neo binz/node\" \"/opt/neo binz/src/main.ts\" --open %f\n"), "{d}");
    assert!(d.contains("\nMimeType=application/x-nzb;\n"));
    assert!(d.contains("\nTerminal=false\n"));
    assert!(d.contains("\nType=Application\n"));
    assert!(build_desktop_file(&Launcher { command: "/usr/bin/neobinz".into(), args: vec![] }).contains("\nExec=/usr/bin/neobinz %f\n"));
    assert!(build_desktop_file(&Launcher { command: "/x".into(), args: vec!["100%".into()] }).contains("Exec=/x 100%% %f"));
    assert!(build_desktop_file(&Launcher { command: "/a$b".into(), args: vec![] }).contains("Exec=\"/a\\$b\" %f"));
}

#[test]
fn mime_xml() {
    let x = build_mime_xml();
    assert!(x.contains("type=\"application/x-nzb\""));
    assert!(x.contains("<glob pattern=\"*.nzb\"/>"));
}

#[test]
fn windows_registrierungsbefehle() {
    let l = Launcher { command: "C:\\Program Files\\nodejs\\node.exe".into(), args: vec!["C:\\Neo Binz\\src\\main.ts".into()] };
    assert_eq!(build_windows_command_line(&l), "\"C:\\Program Files\\nodejs\\node.exe\" \"C:\\Neo Binz\\src\\main.ts\" \"%1\"");
    let cmds = build_windows_registry_commands(&l);
    assert_eq!(cmds[0], ["add", "HKCU\\Software\\Classes\\.nzb", "/ve", "/d", "NeoBinz.nzb", "/f"]);
    assert!(cmds.iter().any(|c| c[1] == "HKCU\\Software\\Classes\\NeoBinz.nzb" && c[4] == "NZB-Datei"));
    let open = cmds.iter().find(|c| c[1].ends_with("shell\\open\\command")).unwrap();
    assert_eq!(open[4], build_windows_command_line(&l));
    assert!(cmds.iter().all(|c| c[0] == "add" && c.last().unwrap() == "/f" && c[1].starts_with("HKCU\\")), "nur HKCU");
    // Rust-Ausgabe: nur die exe ohne Argumente
    let exe = Launcher { command: "C:\\Program Files\\NeoBinz\\neobinz.exe".into(), args: vec![] };
    assert_eq!(build_windows_command_line(&exe), "\"C:\\Program Files\\NeoBinz\\neobinz.exe\" \"%1\"");
    assert!(Launcher::current().args.is_empty());
}

#[tokio::test]
async fn register_windows_ruft_reg_exe_pro_eintrag_auf() {
    type Calls = Arc<Mutex<Vec<(String, Vec<String>)>>>;
    let calls: Calls = Arc::default();
    let c2 = calls.clone();
    let run = run_fn(move |c, a| {
        c2.lock().unwrap().push((c, a));
        async { RunOutput { code: Some(0), output: String::new() } }
    });
    let env = IntegrationEnv { platform: Some("win32".into()), run: Some(run), ..Default::default() };
    let msg = register_nzb_handler(&Launcher { command: "node".into(), args: vec!["m.ts".into()] }, &env).await;
    let calls = calls.lock().unwrap().clone();
    assert_eq!(calls.len(), 9);
    let open = calls.iter().find(|(_, a)| a[1] == "HKCU\\Software\\Classes\\nzblnk\\shell\\open\\command").unwrap();
    assert_eq!(open.1[4], "node m.ts --nzblnk \"%1\"");
    assert!(calls.iter().all(|(c, _)| c == "reg.exe"));
    assert!(msg.contains("NeoBinz"));
    let fail_run = run_fn(|_, _| async { RunOutput { code: Some(1), output: "Zugriff verweigert".into() } });
    let env = IntegrationEnv { platform: Some("win32".into()), run: Some(fail_run), ..Default::default() };
    let fail = register_nzb_handler(&Launcher { command: "node".into(), args: vec![] }, &env).await;
    assert!(fail.contains("fehlgeschlagen"), "{fail}");
    assert!(fail.contains("Zugriff verweigert"));
}

#[tokio::test]
async fn register_linux_schreibt_nur_ins_uebergebene_home() {
    let home = tempfile::tempdir().unwrap();
    let calls: Arc<Mutex<Vec<String>>> = Arc::default();
    let c2 = calls.clone();
    let run = run_fn(move |c, a| {
        c2.lock().unwrap().push(std::iter::once(c).chain(a).collect::<Vec<_>>().join(" "));
        async { RunOutput { code: Some(0), output: String::new() } }
    });
    let env = IntegrationEnv { platform: Some("linux".into()), home: Some(home.path().into()), run: Some(run) };
    let msg = register_nzb_handler(&launcher(), &env).await;
    assert!(msg.contains("geöffnet"), "{msg}");
    let share = home.path().join(".local").join("share");
    let desktop = share.join("applications").join("neobinz.desktop");
    assert!(std::fs::read_to_string(&desktop).unwrap().contains("MimeType=application/x-nzb;"));
    assert!(std::fs::read_to_string(share.join("mime").join("packages").join("neobinz-nzb.xml")).unwrap().contains("x-nzb"));
    let links = std::fs::read_to_string(share.join("applications").join("neobinz-nzblnk.desktop")).unwrap();
    assert!(links.contains("--open --nzblnk %u\n") && links.contains("MimeType=x-scheme-handler/nzblnk;") && links.contains("NoDisplay=true"), "{links}");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(std::fs::metadata(&desktop).unwrap().permissions().mode() & 0o100, 0o100, "ausführbar");
    }
    let calls = calls.lock().unwrap().clone();
    assert!(calls.iter().any(|c| c.starts_with("update-mime-database ")));
    assert!(calls.contains(&"xdg-mime default neobinz.desktop application/x-nzb".to_string()));
    assert!(calls.contains(&"xdg-mime default neobinz-nzblnk.desktop x-scheme-handler/nzblnk".to_string()));
}

#[tokio::test]
async fn fehlende_linux_tools_liefern_klare_meldung() {
    let home = tempfile::tempdir().unwrap();
    let run = run_fn(|_, _| async { RunOutput { code: None, output: "ENOENT".into() } });
    let env = IntegrationEnv { platform: Some("linux".into()), home: Some(home.path().into()), run: Some(run) };
    let msg = register_nzb_handler(&launcher(), &env).await;
    assert!(msg.contains("xdg-mime") || msg.contains("xdg-utils"), "{msg}");
    let other = register_nzb_handler(&launcher(), &IntegrationEnv { platform: Some("freebsd".into()), ..Default::default() }).await;
    assert!(other.contains("nicht unterstützt"), "{other}");
}
