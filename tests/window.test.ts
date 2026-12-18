import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync, existsSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { tidyWindowProfile, windowArgs } from '../src/window.ts';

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
