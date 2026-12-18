/** App-Fenster: Startoptionen und Aufräumen des eigenen Browserprofils. */
import { existsSync, lstatSync, readdirSync, rmSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';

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
