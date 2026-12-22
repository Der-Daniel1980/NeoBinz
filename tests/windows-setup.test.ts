import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { test } from 'node:test';

const dir = new URL('../build/windows/', import.meta.url);
// Diese Überladungen mit einem einzelnen Zeichen kennt nur Mono/neueres .NET. Im .NET Framework von Windows fehlen sie:
// Ein dort kompiliertes Setup bricht unter Windows sofort mit MissingMethodException ab (0.7.2 und 0.7.3).
const charOverload = /\.(?:Trim|TrimStart|TrimEnd|Split|Contains|StartsWith|EndsWith|Join)\s*\(\s*'/;

test('0.7.4: C#-Quellen des Installers nutzen nur Methoden, die es im .NET Framework gibt', () => {
  const files = readdirSync(dir).filter((f) => f.endsWith('.cs'));
  assert.ok(files.includes('Setup.cs') && files.includes('Launcher.cs'));
  for (const f of files) {
    readFileSync(new URL(f, dir), 'utf8').split('\n').forEach((line, i) => {
      assert.ok(!charOverload.test(line), `${f}:${i + 1}: ${line.trim()} – stattdessen new[] { '…' } bzw. eine Zeichenkette übergeben`);
    });
  }
});

test('0.7.4: die Prüfung erkennt den Fehler aus 0.7.3', () => {
  assert.ok(charOverload.test(`dir = a.Substring(3).Trim('"');`));
  assert.ok(!charOverload.test(`dir = a.Substring(3).Trim(new[] { '"' });`));
  assert.ok(!charOverload.test(`sb.Append('"');`));
});
