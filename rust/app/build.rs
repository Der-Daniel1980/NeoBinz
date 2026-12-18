// Windows: Symbol, Manifest und Versionsinfo in neobinz.exe einbetten (über `zig rc`, kein windres nötig).
use std::path::PathBuf;
use std::process::Command;

fn main() {
    println!("cargo:rerun-if-changed=windows/neobinz.ico");
    println!("cargo:rerun-if-changed=windows/app.manifest");
    println!("cargo:rerun-if-changed=build.rs");
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() != Ok("windows") {
        return;
    }
    let dir = PathBuf::from(std::env::var("CARGO_MANIFEST_DIR").unwrap()).join("windows");
    let out = PathBuf::from(std::env::var("OUT_DIR").unwrap());
    let ver = std::env::var("CARGO_PKG_VERSION").unwrap();
    let nums: Vec<u32> = ver.split(['.', '-', '+']).filter_map(|p| p.parse().ok()).chain([0, 0, 0, 0]).take(4).collect();
    let v4 = format!("{},{},{},{}", nums[0], nums[1], nums[2], nums[3]);
    let esc = |p: PathBuf| p.to_string_lossy().replace('\\', "\\\\");
    let rc = format!(
        r#"#pragma code_page(65001)
1 ICON "{ico}"
1 24 "{manifest}"
1 VERSIONINFO
FILEVERSION {v4}
PRODUCTVERSION {v4}
FILEOS 0x40004
FILETYPE 0x1
BEGIN
  BLOCK "StringFileInfo"
  BEGIN
    BLOCK "040704B0"
    BEGIN
      VALUE "CompanyName", "NeoBinz"
      VALUE "FileDescription", "NeoBinz – Usenet-Downloader"
      VALUE "FileVersion", "{ver}"
      VALUE "InternalName", "neobinz"
      VALUE "OriginalFilename", "NeoBinz.exe"
      VALUE "ProductName", "NeoBinz"
      VALUE "ProductVersion", "{ver}"
    END
  END
  BLOCK "VarFileInfo"
  BEGIN
    VALUE "Translation", 0x0407, 1200
  END
END
"#,
        ico = esc(dir.join("neobinz.ico")),
        manifest = esc(dir.join("app.manifest")),
    );
    let rc_path = out.join("neobinz.rc");
    std::fs::write(&rc_path, rc).expect("rc schreiben");
    let res = out.join("neobinz.res");
    let zig = std::env::var("ZIG").unwrap_or_else(|_| "zig".into());
    let st = Command::new(&zig).arg("rc").arg("/fo").arg(&res).arg("--").arg(&rc_path).status();
    match st {
        Ok(s) if s.success() => println!("cargo:rustc-link-arg-bins={}", res.display()),
        other => println!("cargo:warning=Windows-Ressourcen nicht eingebettet (zig rc: {other:?})"),
    }
}
