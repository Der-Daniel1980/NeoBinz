import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const read = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8').replace(/\r\n/g, '\n');

test('0.7.5: Lizenztexte passen zu rust/Cargo.lock (sonst rust/tools/licenses.py ausführen)', () => {
  const lock = new Map<string, Set<string>>();
  for (const m of read('rust/Cargo.lock').matchAll(/name = "([^"]+)"\nversion = "([^"]+)"/g)) {
    if (!lock.has(m[1])) lock.set(m[1], new Set());
    lock.get(m[1])!.add(m[2]);
  }
  const texts = read('rust/licenses/bibliotheken.txt');
  const listed = [...texts.matchAll(/^([\w-]+) (\d+\.\d+\.\S+) \(.+\)$/gm)];
  assert.ok(listed.length > 100, `nur ${listed.length} Bibliotheken gefunden`);
  for (const [, name, version] of listed) assert.ok(lock.get(name)?.has(version), `${name} ${version} steht nicht mehr in Cargo.lock`);
  // direkte Abhängigkeiten müssen alle dabei sein (fängt neu hinzugekommene ab)
  const names = new Set(listed.map((m) => m[1]));
  const deps = read('rust/Cargo.toml').split('[workspace.dependencies]')[1]?.split('\n[')[0] ?? '';
  const table = read('THIRD-PARTY-LICENSES.md');
  for (const m of deps.matchAll(/^([\w-]+)\s*=/gm)) {
    if (m[1].startsWith('nb-') || m[1] === 'tempfile') continue;
    assert.ok(names.has(m[1]), `${m[1]} fehlt in rust/licenses/bibliotheken.txt`);
    assert.ok(table.includes(`[${m[1]}](`), `${m[1]} fehlt in THIRD-PARTY-LICENSES.md`);
  }
  for (const f of ['rust/licenses/bibliotheken.txt', 'rust/licenses/rust-standardbibliothek.html']) assert.doesNotMatch(read(f), /\/home\/|C:\\Users/, `${f} enthält lokale Pfade`);
});

test('0.7.5: alle vier Pakete enthalten die Lizenzen, die Deinstallation entfernt sie', () => {
  for (const f of ['build/build-windows-rust.ps1', 'build/build-windows.ps1', 'build/linux/build-linux-rust.sh', 'build/linux/build-linux.sh']) {
    const s = read(f);
    assert.match(s, /LICENSE\.txt/, f);
    assert.match(s, /THIRD-PARTY-LICENSES\.md/, f);
    if (f.includes('rust')) assert.match(s, /bibliotheken\.txt.*rust-standardbibliothek\.html/, f);
  }
  const setup = read('build/windows/Setup.cs');
  assert.equal(setup.match(/new\[\] \{ "app", "runtime", "tools",[^}]*"licenses" \}/g)?.length, 2);
});
