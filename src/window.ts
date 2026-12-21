/** App-Fenster: Startoptionen und Aufräumen des eigenen Browserprofils. */
import { existsSync, lstatSync, readdirSync, rmSync, unlinkSync } from 'node:fs';
import { join, posix } from 'node:path';

/** Browser im PATH (Linux/macOS), in dieser Reihenfolge. */
export const UNIX_BROWSERS = ['chromium', 'chromium-browser', 'google-chrome', 'google-chrome-stable', 'microsoft-edge', 'brave-browser'];
/** Browser als Flatpak (z. B. Bazzite, Fedora Silverblue, Steam Deck): App-IDs in dieser Reihenfolge. */
export const FLATPAK_BROWSERS = ['com.google.Chrome', 'org.chromium.Chromium', 'com.microsoft.Edge', 'com.brave.Browser', 'io.github.ungoogled_software.ungoogled_chromium'];

export interface WindowBrowser { exe: string; profile: string }

/** Sucht unter Linux/macOS einen Chromium-Browser: zuerst im PATH, dann als Flatpak (Startskript unter
 *  `flatpak/exports/bin` des Benutzers bzw. des Systems). Ein Flatpak-Browser darf in der Sandbox nicht in
 *  `~/.config/neobinz` schreiben; sein Fensterprofil liegt deshalb unter `~/.var/app/<ID>/data/neobinz-fenster`. */
export function findUnixBrowser(o: { pathDirs: string[]; home?: string; dataHome?: string; defaultProfile: string; isFile: (p: string) => boolean }): WindowBrowser | null {
  for (const d of o.pathDirs) {
    if (!d) continue;
    for (const n of UNIX_BROWSERS) { const exe = posix.join(d, n); if (o.isFile(exe)) return { exe, profile: o.defaultProfile }; }
  }
  if (!o.home) return null;
  const userData = o.dataHome || posix.join(o.home, '.local', 'share');
  const exportDirs = [posix.join(userData, 'flatpak', 'exports', 'bin'), '/var/lib/flatpak/exports/bin'];
  for (const id of FLATPAK_BROWSERS) {
    for (const d of exportDirs) {
      const exe = posix.join(d, id);
      if (o.isFile(exe)) return { exe, profile: posix.join(o.home, '.var', 'app', id, 'data', 'neobinz-fenster') };
    }
  }
  return null;
}

/** Startoptionen für das App-Fenster; die `--disable-…`-Schalter verhindern, dass Edge/Chrome
 *  Zusatzkomponenten (Wallet, Shopping, Filterlisten, Modelle – mehrere 100 MB) ins Profil lädt. */
export function windowArgs(appUrl: string, profile: string): string[] {
  return [`--app=${appUrl}`, `--user-data-dir=${profile}`, '--no-first-run', '--no-default-browser-check',
    '--disable-component-update', '--disable-background-networking', '--disk-cache-size=33554432', '--window-size=1200,800'];
}

/** Ist das Fensterprofil gerade von einem laufenden Browser belegt? */
function profileInUse(profile: string): boolean {
  if (process.platform === 'win32') {
    // Chromium hält „lockfile“ ohne Löschfreigabe offen, solange es läuft
    try { unlinkSync(join(profile, 'lockfile')); return false; } catch (e: any) { return e?.code !== 'ENOENT'; }
  }
  try { lstatSync(join(profile, 'SingletonLock')); return true; } catch { return false; }
}

/** Räumt das Fensterprofil auf, solange kein Fenster offen ist: „Default“ und die Dateien der obersten
 *  Ebene bleiben, alle anderen Ordner sind Browser-Komponenten/Zwischenspeicher. Gibt die Zahl gelöschter Ordner zurück. */
export function tidyWindowProfile(profile: string): number {
  if (!existsSync(profile) || profileInUse(profile)) return 0;
  let n = 0;
  for (const e of readdirSync(profile, { withFileTypes: true })) {
    if (!e.isDirectory() || e.name.toLowerCase() === 'default') continue;
    try { rmSync(join(profile, e.name), { recursive: true, force: true }); n++; } catch { /* belegt */ }
  }
  try {
    for (const e of readdirSync(join(profile, 'Default'), { withFileTypes: true })) {
      if (e.isDirectory() && ['cache', 'code cache', 'gpucache', 'dawngraphitecache', 'dawnwebgpucache'].includes(e.name.toLowerCase())) {
        try { rmSync(join(profile, 'Default', e.name), { recursive: true, force: true }); } catch { /* belegt */ }
      }
    }
  } catch { /* kein Default */ }
  return n;
}
