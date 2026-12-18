//! Plattformabhängige Systemabfragen: Kerne, freier Arbeitsspeicher, freier Plattenplatz, Laufwerkskennung.
use std::path::Path;

/// Anzahl nutzbarer Kerne (mindestens 1).
pub fn available_parallelism() -> usize {
    std::thread::available_parallelism().map(|n| n.get()).unwrap_or(1)
}

/// Verfügbarer Arbeitsspeicher in Bytes (Linux: MemAvailable, sonst sysinfo; Windows: GlobalMemoryStatusEx).
pub fn free_memory() -> u64 {
    imp::free_memory()
}

/// Freier Platz (für den Aufrufer verfügbar) des Laufwerks, auf dem `p` liegt.
pub(crate) fn free_space(p: &Path) -> Option<u64> {
    imp::free_space(p)
}

/// Kennung des Laufwerks (unix: st_dev, Windows: Volume-Seriennummer).
pub(crate) fn device_id(p: &Path) -> Option<u64> {
    imp::device_id(p)
}

#[cfg(unix)]
mod imp {
    use std::ffi::CString;
    use std::os::unix::ffi::OsStrExt;
    use std::os::unix::fs::MetadataExt;
    use std::path::Path;

    pub fn free_memory() -> u64 {
        if let Ok(s) = std::fs::read_to_string("/proc/meminfo") {
            for line in s.lines() {
                if let Some(rest) = line.strip_prefix("MemAvailable:") {
                    let kb: u64 = rest.trim().trim_end_matches("kB").trim().parse().unwrap_or(0);
                    if kb > 0 {
                        return kb.saturating_mul(1024);
                    }
                }
            }
        }
        sysinfo_free()
    }

    #[cfg(any(target_os = "linux", target_os = "android"))]
    fn sysinfo_free() -> u64 {
        // SAFETY: sysinfo füllt nur die übergebene, nullinitialisierte Struktur.
        let mut si: libc::sysinfo = unsafe { std::mem::zeroed() };
        if unsafe { libc::sysinfo(&mut si) } != 0 {
            return 0;
        }
        (si.freeram as u64).saturating_mul(si.mem_unit as u64)
    }

    #[cfg(not(any(target_os = "linux", target_os = "android")))]
    fn sysinfo_free() -> u64 {
        0
    }

    #[allow(clippy::unnecessary_cast)]
    pub fn free_space(p: &Path) -> Option<u64> {
        let c = CString::new(p.as_os_str().as_bytes()).ok()?;
        // SAFETY: gültiger C-String, Ausgabe in nullinitialisierte Struktur.
        let mut st: libc::statvfs = unsafe { std::mem::zeroed() };
        if unsafe { libc::statvfs(c.as_ptr(), &mut st) } != 0 {
            return None;
        }
        let bsize = if st.f_frsize as u64 > 0 { st.f_frsize as u64 } else { st.f_bsize as u64 };
        Some((st.f_bavail as u64).saturating_mul(bsize))
    }

    pub fn device_id(p: &Path) -> Option<u64> {
        std::fs::metadata(p).ok().map(|m| m.dev())
    }
}

#[cfg(windows)]
mod imp {
    use std::os::windows::ffi::OsStrExt;
    use std::os::windows::fs::OpenOptionsExt;
    use std::os::windows::io::AsRawHandle;
    use std::path::Path;

    use windows_sys::Win32::Storage::FileSystem::{
        BY_HANDLE_FILE_INFORMATION, FILE_FLAG_BACKUP_SEMANTICS, GetDiskFreeSpaceExW, GetFileInformationByHandle,
    };
    use windows_sys::Win32::System::SystemInformation::{GlobalMemoryStatusEx, MEMORYSTATUSEX};

    pub fn free_memory() -> u64 {
        // SAFETY: Struktur mit gesetzter Länge, nur Ausgabe.
        let mut m: MEMORYSTATUSEX = unsafe { std::mem::zeroed() };
        m.dwLength = std::mem::size_of::<MEMORYSTATUSEX>() as u32;
        if unsafe { GlobalMemoryStatusEx(&mut m) } == 0 {
            return 0;
        }
        m.ullAvailPhys
    }

    fn wide(p: &Path) -> Vec<u16> {
        p.as_os_str().encode_wide().chain(std::iter::once(0)).collect()
    }

    pub fn free_space(p: &Path) -> Option<u64> {
        let w = wide(p);
        let mut avail: u64 = 0;
        // SAFETY: nullterminierter Pfad, Ausgabezeiger auf lokale Variable, übrige Zeiger null.
        let ok = unsafe { GetDiskFreeSpaceExW(w.as_ptr(), &mut avail, std::ptr::null_mut(), std::ptr::null_mut()) };
        (ok != 0).then_some(avail)
    }

    pub fn device_id(p: &Path) -> Option<u64> {
        let f = std::fs::OpenOptions::new()
            .access_mode(0)
            .share_mode(7)
            .custom_flags(FILE_FLAG_BACKUP_SEMANTICS)
            .open(p)
            .ok()?;
        // SAFETY: gültiges Handle, Ausgabe in lokale Struktur.
        let mut info: BY_HANDLE_FILE_INFORMATION = unsafe { std::mem::zeroed() };
        let ok = unsafe { GetFileInformationByHandle(f.as_raw_handle() as _, &mut info) };
        (ok != 0).then_some(info.dwVolumeSerialNumber as u64)
    }
}

#[cfg(not(any(unix, windows)))]
mod imp {
    use std::path::Path;
    pub fn free_memory() -> u64 {
        0
    }
    pub fn free_space(_p: &Path) -> Option<u64> {
        None
    }
    pub fn device_id(_p: &Path) -> Option<u64> {
        None
    }
}
