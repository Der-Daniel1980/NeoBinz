// End-to-End: Engine lädt von Mock-Usenet-Servern, baut Dateien zusammen,
// nutzt Backup-Server, deobfuskiert per par2 und repariert mit nachgeladenen Recovery-Daten.
import { fileURLToPath } from 'node:url';
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { createServer } from 'node:net';
import { request as httpRequest } from 'node:http';

const home = mkdtempSync(join(tmpdir(), 'neobinz-e2e-'));
process.env.NEOBINZ_HOME = join(home, 'data');

const { Engine } = await import('../src/engine.ts');
const { defaultConfig, normalizeServer } = await import('../src/config.ts');
const { startHttpServer } = await import('../src/server.ts');
const { startMockNntp } = await import('./helpers/mock-nntp.ts');
const { makeTestRelease } = await import('./helpers/make-nzb.ts');

const PAR2 = process.env.NEOBINZ_TEST_PAR2 ?? (process.platform === 'win32' ? fileURLToPath(new URL('../tools/par2/par2.exe', import.meta.url)) : 'par2');
const hasPar2 = existsSync(PAR2) || spawnSync(PAR2, ['-V']).status === 0;

function freePort(): Promise<number> {
  return new Promise((res) => {
    const s = createServer().listen(0, '127.0.0.1', () => {
      const p = (s.address() as any).port;
      s.close(() => res(p));
    });
  });
}

/** Erstellt eine Testveröffentlichung: Datendatei + par2-Satz (10 % Redundanz). */
function makeRelease(size: number): Array<{ name: string; data: Buffer }> {
  const src = mkdtempSync(join(home, 'src-'));
  const data = randomBytes(size);
  writeFileSync(join(src, 'film.mkv'), data);
  const files = [{ name: 'film.mkv', data }];
  if (hasPar2) {
    const r = spawnSync(PAR2, ['c', '-q', '-q', '-r30', '-n2', '-s65536', 'film.par2', 'film.mkv'], { cwd: src });
    assert.equal(r.status, 0, 'par2 create');
    for (const n of readdirSync(src).filter((x) => x.endsWith('.par2'))) {
      files.push({ name: n, data: readFileSync(join(src, n)) });
    }
  }
  return files;
}

async function waitFor(fn: () => boolean, ms = 30_000): Promise<void> {
  const t0 = Date.now();
  while (!fn()) {
    if (Date.now() - t0 > ms) throw new Error('Zeitüberschreitung');
    await new Promise((r) => setTimeout(r, 50));
  }
}

function makeEngine(servers: Array<{ port: number; priority: number }>, sub: string) {
  process.env.NEOBINZ_HOME = join(home, sub, 'data');
  const cfg = defaultConfig();
  cfg.downloadDir = join(home, sub, 'inc');
  cfg.completeDir = join(home, sub, 'done');
  cfg.minFreeSpaceMB = 0;
  cfg.tools.par2 = hasPar2 ? PAR2 : '';
  cfg.servers = servers.map((s, i) => normalizeServer({
    name: `S${i}`, host: '127.0.0.1', port: s.port, ssl: false, connections: 4, priority: s.priority, username: 'u', password: 'p',
  }));
  return new Engine(cfg);
}

const mocks: Array<{ close(): Promise<void> }> = [];
after(async () => { for (const m of mocks) await m.close(); });

test('obfuskierte Veröffentlichung: Download, Zusammenbau, Deobfuskierung', { skip: !hasPar2 && 'par2 fehlt' }, async () => {
  const files = makeRelease(1_500_000);
  const rel = makeTestRelease(files, { segmentSize: 100_000, obfuscate: true });
  const srv = await startMockNntp({ articles: rel.articles, username: 'u', password: 'p' });
  mocks.push(srv);
  const engine = makeEngine([{ port: srv.port, priority: 0 }], 'a');
  await engine.start();
  try {
    await engine.addNzb(rel.nzbXml, 'Mein Film.nzb');
    await waitFor(() => engine.history.length === 1);
    const h = engine.history[0];
    assert.equal(h.status, 'done', h.message + '\n' + h.log.join('\n'));
    const out = join(h.path, 'film.mkv');
    assert.ok(existsSync(out), `film.mkv fehlt in ${h.path}: ${readdirSync(h.path)}`);
    assert.ok(readFileSync(out).equals(files[0].data), 'Inhalt identisch');
  } finally {
    await engine.stop();
  }
});

test('Backup-Server liefert fehlende Artikel; Recovery-par2 wird übersprungen', async () => {
  const files = makeRelease(1_200_000);
  const rel = makeTestRelease(files, { segmentSize: 100_000 });
  const primaryArticles = new Map(rel.articles);
  // drei Artikel der Datendatei fehlen auf dem Hauptserver
  const ids = [...rel.articles.keys()];
  for (const k of ids.slice(2, 5)) primaryArticles.delete(k);
  const primary = await startMockNntp({ articles: primaryArticles, username: 'u', password: 'p' });
  const backup = await startMockNntp({ articles: rel.articles, username: 'u', password: 'p' });
  mocks.push(primary, backup);
  const engine = makeEngine([{ port: primary.port, priority: 0 }, { port: backup.port, priority: 1 }], 'b');
  await engine.start();
  try {
    await engine.addNzb(rel.nzbXml, 'Backup Test.nzb');
    await waitFor(() => engine.history.length === 1);
    const h = engine.history[0];
    assert.equal(h.status, 'done', h.message + '\n' + h.log.join('\n'));
    assert.ok(readFileSync(join(h.path, 'film.mkv')).equals(files[0].data));
    assert.equal(backup.stats.bodyRequests, 3, 'Backup nur für die fehlenden Artikel');
    const st = engine.getStats();
    assert.equal(st.total.done, 1, 'Statistik zählt den fertigen Download');
    assert.equal(st.months.length, 1);
    if (hasPar2) {
      const recoveryIds = new Set<string>();
      // Recovery-Dateien (vol) dürfen nicht geladen worden sein
      const total = primary.stats.bodyRequests + backup.stats.bodyRequests;
      assert.ok(total < rel.articles.size + 3, `Recovery-par2 wurde übersprungen (${total} Anfragen)`);
      void recoveryIds;
    }
  } finally {
    await engine.stop();
  }
  // nach dem Beenden steht alles in stats.json – auch die Bytes des letzten Takts
  const saved = JSON.parse(readFileSync(join(process.env.NEOBINZ_HOME!, 'stats.json'), 'utf8'));
  const m: any = Object.values(saved.months)[0];
  assert.equal(m.done, 1);
  assert.ok(m.bytes >= 1_200_000, `geladene Bytes gezählt (${m.bytes})`);
});

test('fehlende Artikel überall: Recovery nachladen und par2-Reparatur', { skip: !hasPar2 && 'par2 fehlt' }, async () => {
  const files = makeRelease(1_000_000);
  const rel = makeTestRelease(files, { segmentSize: 100_000 });
  const ids = [...rel.articles.keys()];
  const partial = new Map(rel.articles);
  partial.delete(ids[3]); // ein Artikel der Datendatei fehlt endgültig
  const srv = await startMockNntp({ articles: partial, username: 'u', password: 'p' });
  mocks.push(srv);
  const engine = makeEngine([{ port: srv.port, priority: 0 }], 'c');
  await engine.start();
  try {
    await engine.addNzb(rel.nzbXml, 'Reparatur.nzb');
    await waitFor(() => engine.history.length === 1, 60_000);
    const h = engine.history[0];
    assert.equal(h.status, 'done', h.message + '\n' + h.log.join('\n'));
    assert.ok(readFileSync(join(h.path, 'film.mkv')).equals(files[0].data), 'repariert identisch');
  } finally {
    await engine.stop();
  }
});

test('HTTP: CSRF-Schutz, Host-Prüfung und SABnzbd-API (NZB-Monkey)', async () => {
  const files = [{ name: 'klein.bin', data: randomBytes(50_000) }];
  const rel = makeTestRelease(files, { segmentSize: 100_000 });
  const engine = makeEngine([], 'd');
  engine.cfg.ui.port = await freePort();
  await engine.start();
  let cfg = engine.cfg;
  const server = await startHttpServer({ engine, getConfig: () => cfg, setConfig: async (c) => { cfg = c; }, launcher: { command: 'x', args: [] } });
  const base = `http://127.0.0.1:${cfg.ui.port}`;
  try {
    assert.equal((await fetch(`${base}/api/state`)).status, 403, 'ohne Header');
    assert.equal((await fetch(`${base}/api/state`, { headers: { 'X-NeoBinz': '1' } })).status, 200);
    const evilStatus = await new Promise<number>((res, rej) => {
      const rq = httpRequest({ host: '127.0.0.1', port: cfg.ui.port, path: '/api/state', headers: { 'X-NeoBinz': '1', Host: 'evil.example.com' } }, (r) => { r.resume(); res(r.statusCode ?? 0); });
      rq.on('error', rej);
      rq.end();
    });
    assert.equal(evilStatus, 403, 'DNS-Rebinding');
    assert.equal((await fetch(`${base}/index.html`)).status, 200, 'UI ausgeliefert');
    assert.equal((await fetch(`${base}/../package.json`)).status !== 200, true);

    const v = await (await fetch(`${base}/api?mode=version&output=json`)).json();
    assert.ok(v.version);
    const bad = await fetch(`${base}/api?mode=addfile&apikey=falsch`, { method: 'POST' });
    assert.equal(bad.status, 403);

    // So sendet NZB-Monkey (target_sabnzbd): multipart, Feld "name"
    const fd = new FormData();
    fd.append('name', new Blob([rel.nzbXml], { type: 'application/x-nzb' }), 'Monkey Test.nzb');
    const r = await fetch(`${base}/api?mode=addfile&output=json&apikey=${cfg.ui.apiKey}&nzbname=Monkey%20Test.nzb&password=geheim&priority=-100`, { method: 'POST', body: fd });
    const j = await r.json();
    assert.equal(j.status, true, JSON.stringify(j));
    assert.equal(j.nzo_ids.length, 1);
    const st = engine.state();
    assert.equal(st.queue.length, 1);
    assert.equal(st.queue[0].name, 'Monkey Test');
    assert.equal(st.queue[0].password, 'geheim');
  } finally {
    server.close();
    await engine.stop();
  }
});

test('Aufräumen: Reste früherer Versuche und „Dateien löschen“ im Verlauf', async () => {
  const data = randomBytes(300_000);
  const rel = makeTestRelease([{ name: 'film.mkv', data }, { name: 'film.nfo', data: Buffer.from('info') }], { segmentSize: 100_000 });
  const srv = await startMockNntp({ articles: rel.articles, username: 'u', password: 'p' });
  mocks.push(srv);
  const engine = makeEngine([{ port: srv.port, priority: 0 }], 'clean');
  engine.cfg.post.cleanupAll = true;
  const inc = engine.cfg.downloadDir;
  // eigener alter Versuch (wird gelöscht), ähnlich benannter fremder Auftrag und Alt.Binz-Ordner (bleiben)
  const old = join(inc, 'Aufraeumen Test.aaaaaaaaaaaa');
  mkdirSync(join(old, 'sub'), { recursive: true });
  writeFileSync(join(old, 'rest.par2'), 'x');
  writeFileSync(join(old, 'sub', 'y.txt'), 'y');
  const other = join(inc, 'Aufraeumen Test Extended.bbbbbbbbbbbb');
  mkdirSync(other, { recursive: true });
  writeFileSync(join(other, 'keep.txt'), 'k');
  const foreign = join(inc, 'Aufraeumen Test');
  mkdirSync(foreign, { recursive: true });
  writeFileSync(join(foreign, 'alt.nfo'), 'a');
  await engine.start();
  try {
    await engine.addNzb(rel.nzbXml, 'Aufraeumen Test.nzb');
    await waitFor(() => engine.history.length === 1);
    const h = engine.history[0];
    assert.equal(h.status, 'done', h.message + '\n' + h.log.join('\n'));
    assert.ok(readFileSync(join(h.path, 'film.mkv')).equals(data));
    assert.equal(existsSync(old), false, 'alter Versuch gelöscht');
    assert.ok(existsSync(join(other, 'keep.txt')), 'anderer Auftrag bleibt');
    assert.ok(existsSync(join(foreign, 'alt.nfo')), 'nicht übernommener fremder Ordner bleibt');
    assert.deepEqual(readdirSync(inc).sort(), ['Aufraeumen Test', 'Aufraeumen Test Extended.bbbbbbbbbbbb'], 'eigener Auftragsordner weg');

    // Schutz: Pfade außerhalb bzw. der Fertig-Ordner selbst werden nicht gelöscht
    engine.history.unshift({ ...h, id: 'aussen', path: home });
    await assert.rejects(engine.deleteHistoryFiles('aussen'), (e: any) => e.status === 400);
    engine.history.unshift({ ...h, id: 'wurzel', path: engine.cfg.completeDir });
    await assert.rejects(engine.deleteHistoryFiles('wurzel'), (e: any) => e.status === 400);
    assert.ok(existsSync(engine.cfg.completeDir));
    engine.deleteHistory('aussen'); engine.deleteHistory('wurzel');

    const msg = await engine.deleteHistoryFiles(h.id);
    assert.match(msg, /Dateien gelöscht/);
    assert.equal(existsSync(h.path), false, 'Dateien gelöscht');
    assert.equal(engine.history.length, 0, 'Eintrag entfernt');
    await assert.rejects(engine.deleteHistoryFiles(h.id), (e: any) => e.status === 404);
  } finally {
    await engine.stop();
  }
});

test('HTTP: Einstellungen exportieren und importieren (verschlüsselt)', async () => {
  const engine = makeEngine([], 'tr');
  engine.cfg.ui.port = await freePort();
  engine.cfg.servers = [normalizeServer({ id: 'x1', name: 'Export', host: 'news.example.org', username: 'u', password: 'pw-export' })];
  await engine.start();
  let cfg = engine.cfg;
  const server = await startHttpServer({ engine, getConfig: () => cfg, setConfig: async (c) => { cfg = c; }, launcher: { command: 'x', args: [] } });
  const base = `http://127.0.0.1:${cfg.ui.port}`;
  const post = (p: string, b: unknown) => fetch(base + p, { method: 'POST', headers: { 'X-NeoBinz': '1', 'Content-Type': 'application/json' }, body: JSON.stringify(b) });
  try {
    const short = await post('/api/settings/export', { sections: ['servers'], secrets: true, password: 'kurz' });
    assert.equal(short.status, 400);
    const file = await (await post('/api/settings/export', { sections: ['servers', 'post'], secrets: true, password: 'export-pw-123' })).json();
    assert.equal(file.encrypted, true);
    assert.ok(!JSON.stringify(file).includes('pw-export'));
    const need = await (await post('/api/settings/import-preview', { file })).json();
    assert.equal(need.needPassword, true);
    assert.equal((await post('/api/settings/import-preview', { file, password: 'falsch-falsch' })).status, 400);
    cfg = { ...cfg, servers: [] };
    const r = await (await post('/api/settings/import', { file, password: 'export-pw-123', sections: ['servers'] })).json();
    assert.deepEqual(r.applied, ['servers']);
    assert.notEqual(r.config.servers[0].password, 'pw-export', 'Antwort maskiert');
    assert.equal(cfg.servers[0].password, 'pw-export', 'gespeichert');
  } finally { server.close(); await engine.stop(); }
});
