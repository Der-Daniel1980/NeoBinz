import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const read = (p: string) => readFileSync(new URL(`../ui/${p}`, import.meta.url), 'utf8');

test('Oberfläche: jeder benutzte Text ist in i18n.js auf Deutsch und Englisch vorhanden', () => {
  const texts = new Map([...read('i18n.js').matchAll(/^ {2}'([\w.]+)': \[(['"`]).+?\2, (['"`]).+\3\],?/gm)].map((m) => [m[1], m[0]]));
  assert.ok(texts.size > 150, `nur ${texts.size} Texte gefunden`);
  const used = [
    ...[...read('app.js').matchAll(/\bt\('([\w.]+)'/g)].map((m) => m[1]),
    ...[...read('index.html').matchAll(/data-i18n(?:-[\w-]+)?="([\w.]+)"/g)].map((m) => m[1]),
  ];
  assert.deepEqual([...new Set(used)].filter((k) => !texts.has(k)), []);
});
