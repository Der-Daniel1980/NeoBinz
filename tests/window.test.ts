import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync, existsSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { findUnixBrowser, tidyWindowProfile, windowArgs } from '../src/window.ts';

function profile(): string {
  const d = mkdtempSync(join(tmpdir(), 'nb-fenster-'));
  for (const sub of ['Default/Cache/x', 'Default/Local Storage', 'component_crx_cache/a', 'ProvenanceData/2025/b', 'Edge Wallet/1']) mkdirSync(join(d, sub), { recursive: true });
  writeFileSync(join(d, 'Local State'), '{}');
  writeFileSync(join(d, 'Default/Preferences'), '{}');
  writeFileSync(join(d, 'component_crx_cache/a/big.crx'), Buffer.alloc(1000));
  return d;
}

test('Fensterprofil: Komponenten weg, Einstellungen bleiben', () => {
  const d = profile();
  assert.equal(tidyWindowProfile(d), 3);
  assert.ok(existsSync(join(d, 'Local State')));
  assert.ok(existsSync(join(d, 'Default/Preferences')));
  assert.ok(existsSync(join(d, 'Default/Local Storage')));
  assert.equal(existsSync(join(d, 'Default/Cache')), false);
  assert.equal(existsSync(join(d, 'component_crx_cache')), false);
  assert.equal(existsSync(join(d, 'ProvenanceData')), false);
});

test('Fensterprofil: bleibt unangetastet, solange der Browser läuft', { skip: process.platform === 'win32' && 'Sperre ohne Löschfreigabe nur über Win32 nachstellbar (Rust-Test deckt es ab)' }, () => {
  const d = profile();
  symlinkSync('host-123', join(d, 'SingletonLock'));
  assert.equal(tidyWindowProfile(d), 0);
  assert.ok(existsSync(join(d, 'component_crx_cache/a/big.crx')));
});

test('Fenster-Startoptionen schalten Komponenten-Downloads ab', () => {
  const a = windowArgs('http://127.0.0.1:6790/?app=1', '/p');
  assert.ok(a.includes('--disable-component-update'));
  assert.ok(a.includes('--app=http://127.0.0.1:6790/?app=1'));
});

test('Browser für das App-Fenster: PATH vor Flatpak, Flatpak-Profil im Datenordner der App', () => {
  const has = (...f: string[]) => (p: string) => f.includes(p);
  const prof = '/home/u/.config/neobinz/fenster';
  assert.deepEqual(
    findUnixBrowser({ pathDirs: ['/usr/local/bin', '/usr/bin'], home: '/home/u', defaultProfile: prof, isFile: has('/usr/bin/google-chrome', '/var/lib/flatpak/exports/bin/org.chromium.Chromium') }),
    { exe: '/usr/bin/google-chrome', profile: prof },
  );
  assert.deepEqual(
    findUnixBrowser({ pathDirs: ['/usr/bin', ''], home: '/home/u', defaultProfile: prof, isFile: has('/var/lib/flatpak/exports/bin/org.chromium.Chromium') }),
    { exe: '/var/lib/flatpak/exports/bin/org.chromium.Chromium', profile: '/home/u/.var/app/org.chromium.Chromium/data/neobinz-fenster' },
  );
  // Chrome des Benutzers (eigenes XDG_DATA_HOME) vor Chromium des Systems
  assert.deepEqual(
    findUnixBrowser({ pathDirs: [], home: '/home/u', dataHome: '/daten', defaultProfile: prof, isFile: has('/daten/flatpak/exports/bin/com.google.Chrome', '/var/lib/flatpak/exports/bin/org.chromium.Chromium') }),
    { exe: '/daten/flatpak/exports/bin/com.google.Chrome', profile: '/home/u/.var/app/com.google.Chrome/data/neobinz-fenster' },
  );
  assert.equal(findUnixBrowser({ pathDirs: [], home: '/home/u', defaultProfile: prof, isFile: has('/home/u/.local/share/flatpak/exports/bin/com.brave.Browser') })?.exe, '/home/u/.local/share/flatpak/exports/bin/com.brave.Browser');
  assert.equal(findUnixBrowser({ pathDirs: ['/usr/bin'], home: '/home/u', defaultProfile: prof, isFile: () => false }), null);
  assert.equal(findUnixBrowser({ pathDirs: [], defaultProfile: prof, isFile: has('/var/lib/flatpak/exports/bin/com.google.Chrome') }), null, 'ohne HOME kein Flatpak');
});
