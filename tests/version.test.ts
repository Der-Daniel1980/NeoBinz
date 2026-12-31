import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const read = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8').replace(/\r\n/g, '\n');

test('Versionsnummer steht nur in rust/Cargo.toml, Cargo.lock passt dazu', () => {
  const version = /^version = "([^"]+)"/m.exec(read('rust/Cargo.toml'))![1];
  assert.match(version, /^\d+\.\d+\.\d+$/);
  assert.equal(JSON.parse(read('package.json')).version, undefined);
  const own = [...read('rust/Cargo.lock').matchAll(/name = "(neobinz|nb-[\w-]+)"\nversion = "([^"]+)"/g)];
  assert.ok(own.length > 1);
  for (const [, name, v] of own) assert.equal(v, version, name);
});
