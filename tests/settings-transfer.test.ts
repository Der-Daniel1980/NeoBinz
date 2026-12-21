import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { defaultConfig, normalizeServer, normalizeIndexer } from '../src/config.ts';
import { exportSettings, previewImport, applyImport, openSettingsFile } from '../src/settings-transfer.ts';

function cfg() {
  const c = defaultConfig();
  c.servers = [normalizeServer({ id: 's1', name: 'Haupt', host: 'news.example.org', port: 563, ssl: true, username: 'u1', password: 'geheim-1', connections: 20, priority: 0, enabled: true })];
  c.indexers = [normalizeIndexer({ id: 'i1', name: 'TM', type: 'treasuremaps', url: 'https://tm.example', apiKey: 'key-123', enabled: true })];
  c.downloadDir = 'X:\\gibt\\es\\nicht';
  c.completeDir = '/home/daniel/fertig';
  c.post.cleanupAll = true;
  c.post.script = '';
  c.ui.apiKey = 'sabkey0123456789abcdef';
  return c;
}
const ALL = ['servers', 'indexers', 'folders', 'post', 'tools', 'ui'];
const fakeFs = { isDir: (p: string) => p === '/home/daniel/fertig', isFile: () => false };

test('Export ohne Geheimnisse: Passwörter und Schlüssel leer, nur gewählte Bereiche', async () => {
  const f: any = await exportSettings(cfg(), { sections: ['servers', 'indexers', 'post'], secrets: false, app: '0.6.0' });
  assert.equal(f.format, 'neobinz-settings');
  assert.equal(f.encrypted, false);
  assert.deepEqual(f.content.sections, ['servers', 'indexers', 'post']);
  assert.equal(f.content.settings.servers[0].password, '');
  assert.equal(f.content.settings.indexers[0].apiKey, '');
  assert.equal(f.content.settings.downloadDir, undefined);
  assert.equal(f.content.settings.post.cleanupAll, true);
  assert.ok(!JSON.stringify(f).includes('geheim-1'));
});

test('Verschlüsselter Export: kein Klartext, Rundweg mit Passwort, falsches Passwort scheitert', async () => {
  const f: any = await exportSettings(cfg(), { sections: ALL, secrets: true, password: 'richtig-gut', app: '0.6.0' });
  const raw = JSON.stringify(f);
  for (const s of ['geheim-1', 'key-123', 'news.example.org', 'sabkey0123']) assert.ok(!raw.includes(s), s);
  assert.equal(f.kdf.name, 'pbkdf2-sha256');
  const p = await previewImport(f);
  assert.equal(p.needPassword, true);
  await assert.rejects(previewImport(f, 'falsch-falsch'), /Falsches Passwort/);
  const ok = await previewImport(f, 'richtig-gut');
  assert.deepEqual(ok.sections, ALL);
  assert.equal(ok.secrets, true);
  assert.deepEqual(ok.counts, { servers: 1, indexers: 1 });
  // manipuliertes Chiffrat wird erkannt
  const bad = { ...f, data: Buffer.from(Buffer.from(f.data, 'base64').map((b: number, i: number) => (i === 3 ? b ^ 1 : b))).toString('base64') };
  await assert.rejects(openSettingsFile(bad, 'richtig-gut'), /Falsches Passwort oder beschädigte Datei/);
});

test('Zu kurzes Passwort und leere Auswahl werden abgelehnt', async () => {
  await assert.rejects(exportSettings(cfg(), { sections: ALL, secrets: true, password: 'kurz', app: 'x' }), (e: any) => e.status === 400);
  await assert.rejects(exportSettings(cfg(), { sections: [], secrets: true, app: 'x' }), /mindestens einen Bereich/);
  await assert.rejects(previewImport({ format: 'etwas-anderes' }), /keine NeoBinz-Einstellungsdatei/);
});

test('Import: nur gewählte Bereiche, fehlende Passwörter von gleichem Server behalten, fremde Ordner übersprungen', async () => {
  const src = cfg();
  const file = await exportSettings(src, { sections: ALL, secrets: false, app: '0.6.0' });
  const target = defaultConfig();
  target.servers = [normalizeServer({ id: 'anders', host: 'news.example.org', username: 'u1', password: 'lokal-pw' })];
  target.downloadDir = '/home/daniel/dl';
  const r = await applyImport(target, file, undefined, ['servers', 'folders'], fakeFs);
  assert.deepEqual(r.applied, ['servers', 'folders']);
  assert.equal(r.config.servers.length, 1);
  assert.equal(r.config.servers[0].id, 's1');
  assert.equal(r.config.servers[0].password, 'lokal-pw', 'Passwort vom gleichen Host+Benutzer');
  assert.equal(r.config.downloadDir, '/home/daniel/dl', 'nicht vorhandener Ordner bleibt');
  assert.equal(r.config.completeDir, '/home/daniel/fertig');
  assert.equal(r.config.post.cleanupAll, false, 'Nachbearbeitung nicht gewählt');
  assert.ok(r.notes.some((n) => n.includes('gibt es hier nicht')));
});

test('Import verschlüsselt mit Geheimnissen übernimmt Passwörter, Schlüssel und Programmhinweise', async () => {
  const src = cfg();
  src.post.script = 'nachher.sh "{dir}"';
  src.tools.par2 = '/opt/par2';
  src.ui.host = '0.0.0.0';
  const file = await exportSettings(src, { sections: ALL, secrets: true, password: 'langes-passwort', app: '0.6.0' });
  const p = await previewImport(file, 'langes-passwort');
  assert.equal(p.warnings.length, 3);
  await assert.rejects(applyImport(defaultConfig(), file, undefined, ALL, fakeFs), /verschlüsselt/);
  const r = await applyImport(defaultConfig(), file, 'langes-passwort', ALL, fakeFs);
  assert.equal(r.config.servers[0].password, 'geheim-1');
  assert.equal(r.config.indexers[0].apiKey, 'key-123');
  assert.equal(r.config.ui.apiKey, 'sabkey0123456789abcdef');
  assert.equal(r.config.post.cleanupAll, true);
  assert.equal(r.config.tools.par2, '', 'nicht vorhandenes Programm → automatisch suchen');
});

test('Datei der Rust-Ausgabe (Beispiel) lässt sich öffnen', async () => {
  const f = JSON.parse(readFileSync(new URL('./fixtures/settings-rust.json', import.meta.url), 'utf8'));
  const p = await previewImport(f, 'test-passwort-123');
  assert.equal(p.needPassword, false);
  assert.ok(p.sections.includes('servers'));
  const r = await applyImport(defaultConfig(), f, 'test-passwort-123', ['servers'], fakeFs);
  assert.equal(r.config.servers[0].password, 'rust-geheim');
});

test('Statistik wird mit exportiert und beim Import zurückgegeben', async () => {
  const stats = { version: 1 as const, since: 1000, months: { '2026-11': { bytes: 5000, done: 3, failed: 1 } } };
  const f: any = await exportSettings(cfg(), { sections: ['stats', 'post'], secrets: false, app: '0.7.0', stats });
  assert.deepEqual(f.content.sections, ['post', 'stats']);
  assert.deepEqual(f.content.settings.stats, stats);
  const r = await applyImport(cfg(), f, undefined, ['stats']);
  assert.deepEqual(r.applied, ['stats']);
  assert.deepEqual(r.stats, stats);
  assert.match(r.notes.join(' '), /Statistik übernommen \(1 Monat\)/);
  const ohne = await applyImport(cfg(), f, undefined, ['post']);
  assert.equal(ohne.stats, null);
});
