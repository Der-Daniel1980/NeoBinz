// Helles und dunkles Design: Farben mit genug Kontrast, Start ohne Aufblitzen, Wahl nach System oder fest.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { test } from 'node:test';

const read = (p: string) => readFileSync(new URL(`../ui/${p}`, import.meta.url), 'utf8');
const css = read('style.css');
const vars = (block: string) => Object.fromEntries([...block.matchAll(/--([\w-]+): (#[0-9a-f]{6});/g)].map((m) => [m[1], m[2]]));
const light = vars(/^:root \{([\s\S]*?)^\}/m.exec(css)![1]);
const dark = vars(/^:root\[data-theme="dark"\] \{([\s\S]*?)^\}/m.exec(css)![1]);

function contrast(a: string, b: string): number {
  const lum = (h: string) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16) / 255)
    .map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4)).reduce((s, v, i) => s + v * [0.2126, 0.7152, 0.0722][i], 0);
  const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p);
  return (x + 0.05) / (y + 0.05);
}

test('Design: beide Designs haben dieselben Farben und lesbaren Text', () => {
  assert.deepEqual(Object.keys(dark).sort(), Object.keys(light).sort());
  const pairs = [['text', 'bg'], ['text', 'surface'], ['text', 'surface-2'], ['muted', 'surface'], ['muted', 'bg'], ['accent-text', 'accent'],
    ['accent', 'surface'], ['ok', 'surface'], ['warn', 'surface'], ['err', 'surface'], ['warn', 'warn-soft'], ['err', 'err-soft']];
  for (const [f, b] of pairs) {
    assert.ok(contrast(dark[f], dark[b]) >= 4.5, `dunkel ${f}/${b}: ${contrast(dark[f], dark[b]).toFixed(2)}`);
    assert.ok(contrast(light[f], light[b]) >= 3.9, `hell ${f}/${b}: ${contrast(light[f], light[b]).toFixed(2)}`);
  }
});

function run(opts: { stored?: string | null; system: boolean; blocked?: boolean }) {
  const meta = { content: '' }, root = { dataset: {} as Record<string, string> };
  let stored = opts.stored ?? null, change = () => {}, events = 0;
  const system = { matches: opts.system, addEventListener: (_: string, f: () => void) => { change = f; } };
  const window: any = {};
  runInNewContext(read('theme.js'), {
    window, Event, matchMedia: () => system,
    localStorage: { getItem: () => { if (opts.blocked) throw new Error('gesperrt'); return stored; }, setItem: (_: string, v: string) => { if (opts.blocked) throw new Error('gesperrt'); stored = v; } },
    document: { documentElement: root, querySelector: () => meta, dispatchEvent: () => { events++; } },
  });
  return { window, meta, root, stored: () => stored, events: () => events, setSystem: (d: boolean) => { system.matches = d; change(); } };
}

test('Design: automatisch folgt dem System, eine feste Wahl nicht', () => {
  const r = run({ system: false });
  assert.deepEqual([r.root.dataset.theme, r.meta.content], ['light', light.surface]);
  r.setSystem(true);
  assert.deepEqual([r.root.dataset.theme, r.meta.content], ['dark', dark.surface]);
  r.window.nbTheme.set('light');
  assert.deepEqual([r.root.dataset.theme, r.stored(), r.window.nbTheme.current()], ['light', 'light', 'light']);
  r.setSystem(true);
  assert.equal(r.root.dataset.theme, 'light');
  r.window.nbTheme.set('auto');
  assert.equal(r.root.dataset.theme, 'dark');
  assert.ok(r.events() >= 5);
});

test('Design: gemerkte Wahl gilt schon beim Laden, Unbekanntes und gesperrter Speicher stören nicht', () => {
  assert.equal(run({ stored: 'dark', system: false }).root.dataset.theme, 'dark');
  assert.equal(run({ stored: 'rosa', system: false }).root.dataset.theme, 'light');
  const r = run({ system: true, blocked: true });
  r.window.nbTheme.set('light');
  assert.equal(r.root.dataset.theme, 'light');
  const html = read('index.html');
  assert.ok(html.indexOf('src="theme.js"') < html.indexOf('</head>') && html.indexOf('src="theme.js"') < html.indexOf('style.css'));
});
