// Black-Box-Test der Rust-Ausgabe: startet das fertige Programm (NEOBINZ_BIN) gegen Mock-Usenet-Server
// und prüft es nur über seine HTTP-API, die SABnzbd-API und die MCP-Schnittstelle.
//   NEOBINZ_BIN=C:\…\neobinz.exe node --test tests/rust-binary.test.ts
import { fileURLToPath } from 'node:url';
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { createServer } from 'node:net';
import { request as httpRequest } from 'node:http';
import { createInterface } from 'node:readline';

const { defaultConfig, normalizeServer } = await import('../src/config.ts');
const { startMockNntp } = await import('./helpers/mock-nntp.ts');
const { makeTestRelease } = await import('./helpers/make-nzb.ts');

const BIN = process.env.NEOBINZ_BIN ?? '';
const skip = !BIN || !existsSync(BIN) ? 'NEOBINZ_BIN nicht gesetzt' : false;
const PAR2 = process.env.NEOBINZ_TEST_PAR2 ?? (process.platform === 'win32' ? fileURLToPath(new URL('../tools/par2/par2.exe', import.meta.url)) : 'par2');
const hasPar2 = existsSync(PAR2) || spawnSync(PAR2, ['-V']).status === 0;
const SEVENZIP = process.env.NEOBINZ_TEST_7Z ?? 'C:\\Program Files\\7-Zip\\7z.exe';
const has7z = existsSync(SEVENZIP) || spawnSync(SEVENZIP, []).status === 0;

const home = mkdtempSync(join(tmpdir(), 'neobinz-rust-'));
const mocks: Array<{ close(): Promise<void> }> = [];
const procs: ChildProcess[] = [];
after(async () => {
  for (const p of procs) if (p.exitCode === null) p.kill();
  for (const m of mocks) await m.close();
  await new Promise((r) => setTimeout(r, 300));
  try { rmSync(home, { recursive: true, force: true }); } catch { /* Windows hält evtl. noch Dateien */ }
});

function freePort(): Promise<number> {
  return new Promise((res) => {
    const s = createServer().listen(0, '127.0.0.1', () => {
      const p = (s.address() as any).port;
      s.close(() => res(p));
    });
  });
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function makeRelease(size: number, name = 'film.mkv'): Array<{ name: string; data: Buffer }> {
  const src = mkdtempSync(join(home, 'src-'));
  const data = randomBytes(size);
  writeFileSync(join(src, name), data);
  const files = [{ name, data }];
  if (hasPar2) {
    const r = spawnSync(PAR2, ['c', '-q', '-q', '-r30', '-n2', '-s65536', 'film.par2', name], { cwd: src });
    assert.equal(r.status, 0, 'par2 create');
    for (const n of readdirSync(src).filter((x) => x.endsWith('.par2'))) files.push({ name: n, data: readFileSync(join(src, n)) });
  }
  return files;
}

interface App { base: string; data: string; port: number; proc: ChildProcess; apiKey: string; dirs: { inc: string; done: string } }

async function api(app: App, method: string, path: string, body?: unknown, raw?: Buffer): Promise<any> {
  const r = await fetch(app.base + path, {
    method,
    headers: { 'X-NeoBinz': '1', ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
    body: body !== undefined ? JSON.stringify(body) : raw ? new Uint8Array(raw) : undefined,
  });
  const text = await r.text();
  let j: any = text;
  try { j = JSON.parse(text); } catch { /* Text */ }
  if (!r.ok) throw new Error(`${method} ${path}: HTTP ${r.status} ${text}`);
  return j;
}

function launch(app: Omit<App, 'proc'>, extra: string[] = []): ChildProcess {
  const p = spawn(BIN, ['--no-window', '--data', app.data, '--port', String(app.port), ...extra], { stdio: ['ignore', 'pipe', 'pipe'] });
  let err = '';
  p.stderr!.on('data', (d) => { err += d; });
  p.on('exit', (c) => { if (c && c !== 0) console.error(`neobinz beendet (${c}): ${err}`); });
  procs.push(p);
  return p;
}

async function waitPing(base: string, ms = 20_000): Promise<void> {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    try { if ((await fetch(base + '/api/ping')).ok) return; } catch { /* noch nicht da */ }
    await sleep(100);
  }
  throw new Error('NeoBinz startet nicht');
}

async function startApp(sub: string, servers: Array<{ port: number; priority: number }>, tweak?: (c: any) => void): Promise<App> {
  const root = join(home, sub);
  const data = join(root, 'data');
  mkdirSync(data, { recursive: true });
  const port = await freePort();
  const cfg: any = defaultConfig();
  cfg.downloadDir = join(root, 'inc');
  cfg.completeDir = join(root, 'done');
  cfg.minFreeSpaceMB = 0;
  cfg.ui.port = port;
  cfg.ui.openWindow = false;
  cfg.tools.par2 = hasPar2 ? PAR2 : '';
  cfg.tools.sevenZip = has7z ? SEVENZIP : '';
  cfg.servers = servers.map((s, i) => normalizeServer({
    name: `S${i}`, host: '127.0.0.1', port: s.port, ssl: false, connections: 4, priority: s.priority, username: 'u', password: 'p',
  }));
  tweak?.(cfg);
  writeFileSync(join(data, 'config.json'), JSON.stringify(cfg, null, 2));
  const partial = { base: `http://127.0.0.1:${port}`, data, port, apiKey: cfg.ui.apiKey, dirs: { inc: cfg.downloadDir, done: cfg.completeDir } };
  const proc = launch(partial);
  await waitPing(partial.base);
  return { ...partial, proc };
}

async function stopApp(app: App): Promise<void> {
  if (app.proc.exitCode !== null) return;
  const exited = new Promise((r) => app.proc.once('exit', r));
  try { await api(app, 'POST', '/api/shutdown'); } catch { app.proc.kill(); }
  await Promise.race([exited, sleep(15_000)]);
  assert.notEqual(app.proc.exitCode, null, 'Programm beendet sich');
}

async function waitHistory(app: App, n = 1, ms = 60_000): Promise<any[]> {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    const st = await api(app, 'GET', '/api/state');
    if (st.history.length >= n) return st.history;
    await sleep(150);
  }
  const log = await api(app, 'GET', '/api/log');
  throw new Error('Zeitüberschreitung; Protokoll:\n' + log.map((l: any) => `${l.level} ${l.msg}`).join('\n'));
}

async function addNzb(app: App, xml: string, name: string): Promise<string> {
  const r = await api(app, 'POST', `/api/add?name=${encodeURIComponent(name)}`, undefined, Buffer.from(xml));
  return r.ids[0];
}

async function detail(app: App, h: any): Promise<string> {
  const log = await api(app, 'GET', '/api/log');
  return `${h.message}\n${log.map((l: any) => `${l.level} ${l.msg}`).join('\n')}`;
}

test('Version und Hilfe', { skip }, () => {
  const r = spawnSync(BIN, ['--version'], { encoding: 'utf8' });
  assert.equal(r.status, 0);
  assert.match(r.stdout.trim(), /^\d+\.\d+\.\d+$/);
});

test('obfuskierte Veröffentlichung: Download, Zusammenbau, Deobfuskierung', { skip: skip || (!hasPar2 && 'par2 fehlt') }, async () => {
  const files = makeRelease(1_500_000);
  const rel = makeTestRelease(files, { segmentSize: 100_000, obfuscate: true });
  const srv = await startMockNntp({ articles: rel.articles, username: 'u', password: 'p' });
  mocks.push(srv);
  const app = await startApp('a', [{ port: srv.port, priority: 0 }]);
  try {
    await addNzb(app, rel.nzbXml, 'Mein Film.nzb');
    const [h] = await waitHistory(app);
    assert.equal(h.status, 'done', await detail(app, h));
    const out = join(h.path, 'film.mkv');
    assert.ok(existsSync(out), `film.mkv fehlt in ${h.path}: ${readdirSync(h.path)}`);
    assert.ok(readFileSync(out).equals(files[0].data), 'Inhalt identisch');
  } finally { await stopApp(app); }
});

test('Backup-Server liefert fehlende Artikel', { skip }, async () => {
  const files = makeRelease(1_200_000);
  const rel = makeTestRelease(files, { segmentSize: 100_000 });
  const primaryArticles = new Map(rel.articles);
  for (const k of [...rel.articles.keys()].slice(2, 5)) primaryArticles.delete(k);
  const primary = await startMockNntp({ articles: primaryArticles, username: 'u', password: 'p' });
  const backup = await startMockNntp({ articles: rel.articles, username: 'u', password: 'p' });
  mocks.push(primary, backup);
  const app = await startApp('b', [{ port: primary.port, priority: 0 }, { port: backup.port, priority: 1 }]);
  try {
    await addNzb(app, rel.nzbXml, 'Backup Test.nzb');
    const [h] = await waitHistory(app);
    assert.equal(h.status, 'done', await detail(app, h));
    assert.ok(readFileSync(join(h.path, 'film.mkv')).equals(files[0].data));
    assert.equal(backup.stats.bodyRequests, 3, 'Backup nur für die fehlenden Artikel');
  } finally { await stopApp(app); }
});

test('fehlende Artikel überall: Recovery nachladen und par2-Reparatur', { skip: skip || (!hasPar2 && 'par2 fehlt') }, async () => {
  const files = makeRelease(1_000_000);
  const rel = makeTestRelease(files, { segmentSize: 100_000 });
  const partial = new Map(rel.articles);
  partial.delete([...rel.articles.keys()][3]);
  const srv = await startMockNntp({ articles: partial, username: 'u', password: 'p' });
  mocks.push(srv);
  const app = await startApp('c', [{ port: srv.port, priority: 0 }]);
  try {
    await addNzb(app, rel.nzbXml, 'Reparatur.nzb');
    const [h] = await waitHistory(app);
    assert.equal(h.status, 'done', await detail(app, h));
    assert.ok(readFileSync(join(h.path, 'film.mkv')).equals(files[0].data), 'repariert identisch');
  } finally { await stopApp(app); }
});

test('verschlüsseltes 7z-Archiv: Passwort aus dem NZB-Namen, Entpacken, Aufräumen', { skip: skip || (!has7z && '7-Zip fehlt') }, async () => {
  const src = mkdtempSync(join(home, 'z-'));
  const payload = randomBytes(400_000);
  writeFileSync(join(src, 'inhalt.bin'), payload);
  const r = spawnSync(SEVENZIP, ['a', '-t7z', '-pgeheim123', '-mhe=on', '-v150k', 'paket.7z', 'inhalt.bin'], { cwd: src });
  assert.equal(r.status, 0, '7z erstellen');
  const files = readdirSync(src).filter((n) => n.startsWith('paket.7z')).map((n) => ({ name: n, data: readFileSync(join(src, n)) }));
  assert.ok(files.length >= 3, 'mehrteilig');
  const rel = makeTestRelease(files, { segmentSize: 60_000 });
  const srv = await startMockNntp({ articles: rel.articles, username: 'u', password: 'p' });
  mocks.push(srv);
  const app = await startApp('z', [{ port: srv.port, priority: 0 }], (c) => { c.post.deleteArchives = true; });
  try {
    await addNzb(app, rel.nzbXml, 'Gepackt{{geheim123}}.nzb');
    const [h] = await waitHistory(app);
    assert.equal(h.status, 'done', await detail(app, h));
    const out = join(h.path, 'inhalt.bin');
    assert.ok(existsSync(out), `inhalt.bin fehlt in ${h.path}: ${readdirSync(h.path)}`);
    assert.ok(readFileSync(out).equals(payload), 'entpackt identisch');
    assert.equal(readdirSync(h.path).filter((n) => n.includes('.7z')).length, 0, 'Archive gelöscht');
  } finally { await stopApp(app); }
});

test('Fortsetzen nach hartem Abbruch: setzt fort, Ergebnis vollständig', { skip }, async () => {
  const files = [{ name: 'gross.bin', data: randomBytes(6_000_000) }];
  const rel = makeTestRelease(files, { segmentSize: 100_000 });
  const srv = await startMockNntp({ articles: rel.articles, username: 'u', password: 'p', latencyMs: 120 });
  mocks.push(srv);
  const app = await startApp('r', [{ port: srv.port, priority: 0 }], (c) => { c.servers[0].connections = 1; });
  await addNzb(app, rel.nzbXml, 'Fortsetzen.nzb');
  // warten, bis etwa ein Drittel geladen ist und der Stand gespeichert wurde (alle ≥3 s)
  const t0 = Date.now();
  for (;;) {
    const st = await api(app, 'GET', '/api/state');
    if (st.queue[0]?.progress > 0.3) break;
    if (Date.now() - t0 > 30_000) throw new Error('lädt nicht');
    await sleep(100);
  }
  await sleep(4500);
  const exited = new Promise((r) => app.proc.once('exit', r));
  app.proc.kill('SIGKILL');
  await exited;
  const before = srv.stats.bodyRequests;
  assert.ok(before < rel.articles.size, 'noch nicht fertig');
  // Sperrdatei der abgestürzten Instanz darf den Neustart nicht verhindern
  const proc = launch(app);
  await waitPing(app.base);
  const app2 = { ...app, proc };
  try {
    const [h] = await waitHistory(app2);
    assert.equal(h.status, 'done', await detail(app2, h));
    assert.ok(readFileSync(join(h.path, 'gross.bin')).equals(files[0].data), 'Inhalt identisch');
    // Stand wird alle 3 s gespeichert: nach einem harten Absturz werden nur die letzten Sekunden nachgeladen
    const after = srv.stats.bodyRequests - before;
    assert.ok(after < rel.articles.size * 0.75, `setzt fort statt neu zu laden (${after} Anfragen nach Neustart, ${before} davor, ${rel.articles.size} Artikel)`);
  } finally { await stopApp(app2); }
});

test('HTTP: CSRF-Schutz, Host-Prüfung, Geheimnisse maskiert und SABnzbd-API', { skip }, async () => {
  const rel = makeTestRelease([{ name: 'klein.bin', data: randomBytes(50_000) }], { segmentSize: 100_000 });
  const app = await startApp('d', [], (c) => {
    c.servers = [normalizeServer({ name: 'X', host: '127.0.0.1', port: 1, password: 'sehrgeheim', enabled: false })];
    c.indexers = [{ id: 'ix1', name: 'TM', type: 'treasuremaps', url: 'https://example.invalid', apiKey: 'schluessel42', enabled: false }];
  });
  try {
    assert.equal((await fetch(`${app.base}/api/state`)).status, 403, 'ohne Header');
    assert.equal((await fetch(`${app.base}/api/state`, { headers: { 'X-NeoBinz': '1' } })).status, 200);
    const evil = await new Promise<number>((res, rej) => {
      const rq = httpRequest({ host: '127.0.0.1', port: app.port, path: '/api/state', headers: { 'X-NeoBinz': '1', Host: 'evil.example.com' } }, (r) => { r.resume(); res(r.statusCode ?? 0); });
      rq.on('error', rej);
      rq.end();
    });
    assert.equal(evil, 403, 'DNS-Rebinding');
    const idx = await fetch(`${app.base}/`);
    assert.equal(idx.status, 200, 'UI ausgeliefert');
    assert.match(idx.headers.get('content-security-policy') ?? '', /default-src 'self'/);
    assert.notEqual((await fetch(`${app.base}/%2e%2e/Cargo.toml`)).status, 200);

    const cfg = await api(app, 'GET', '/api/config');
    const txt = JSON.stringify(cfg);
    assert.ok(!txt.includes('sehrgeheim') && !txt.includes('schluessel42'), 'Geheimnisse maskiert');
    // maskiert zurückschicken lässt die Geheimnisse unverändert
    cfg.downloadDir = join(home, 'd', 'inc2');
    await api(app, 'PUT', '/api/config', cfg);
    const onDisk = JSON.parse(readFileSync(join(app.data, 'config.json'), 'utf8'));
    assert.equal(onDisk.servers[0].password, 'sehrgeheim');
    assert.equal(onDisk.indexers[0].apiKey, 'schluessel42');
    assert.equal(onDisk.downloadDir, cfg.downloadDir);

    const v = await (await fetch(`${app.base}/api?mode=version&output=json`)).json();
    assert.ok(v.version);
    assert.equal((await fetch(`${app.base}/api?mode=addfile&apikey=falsch`, { method: 'POST' })).status, 403);
    const fd = new FormData();
    fd.append('name', new Blob([rel.nzbXml], { type: 'application/x-nzb' }), 'Monkey Test.nzb');
    const r = await fetch(`${app.base}/api?mode=addfile&output=json&apikey=${app.apiKey}&nzbname=Monkey%20Test.nzb&password=geheim&priority=-2`, { method: 'POST', body: fd });
    const j = await r.json();
    assert.equal(j.status, true, JSON.stringify(j));
    const st = await api(app, 'GET', '/api/state');
    assert.equal(st.queue.length, 1);
    assert.equal(st.queue[0].name, 'Monkey Test');
    assert.equal(st.queue[0].status, 'paused', 'priority=-2 → pausiert');
    const q = await (await fetch(`${app.base}/sabnzbd/api?mode=queue&output=json&apikey=${app.apiKey}`)).json();
    assert.equal(q.queue.noofslots, 1);
    // Export der NZB
    const nzb = await fetch(`${app.base}/api/jobs/${st.queue[0].id}/nzb`, { headers: { 'X-NeoBinz': '1' } });
    assert.match(await nzb.text(), /<nzb/);
    // Ordner öffnen nur innerhalb der Download-Ordner
    const bad = await fetch(`${app.base}/api/open-folder`, { method: 'POST', headers: { 'X-NeoBinz': '1', 'Content-Type': 'application/json' }, body: JSON.stringify({ path: 'C:\\Windows' }) });
    assert.equal(bad.status, 400);
    const up = await fetch(`${app.base}/api/open-folder`, { method: 'POST', headers: { 'X-NeoBinz': '1', 'Content-Type': 'application/json' }, body: JSON.stringify({ path: join(cfg.downloadDir, '..', '..', 'x') }) });
    assert.equal(up.status, 400, '„..“ führt nicht aus dem Download-Ordner');
    // Umlaut im NZB-Namen (früher Absturz: Schnitt mitten im Zeichen)
    const fd2 = new FormData();
    fd2.append('name', new Blob([rel.nzbXml], { type: 'application/x-nzb' }), 'x.nzb');
    const r2 = await fetch(`${app.base}/api?mode=addfile&output=json&apikey=${app.apiKey}&nzbname=S%C3%B6hne&priority=-2`, { method: 'POST', body: fd2 });
    assert.equal((await r2.json()).status, true);
    // Header mit Zeichen, deren Kleinschreibung die Bytelänge ändert (İ, K), ohne API-Schlüssel
    const evilMp = await fetch(`${app.base}/api`, { method: 'POST', headers: { 'Content-Type': 'multipart/form-data; boundary=x' },
      body: '--x\r\nContent-Disposition: form-data; a="İİİİİİİİİİİİK"; name="q"\r\n\r\nv\r\n--x--\r\n' });
    assert.ok(evilMp.status >= 400);
    const st2 = await api(app, 'GET', '/api/state');
    assert.ok(st2.queue.some((x: any) => x.name === 'Söhne'), 'läuft weiter, Name mit Umlaut');
  } finally { await stopApp(app); }
});

test('Einzelinstanz: zweiter Start übergibt die NZB und beendet sich', { skip }, async () => {
  const rel = makeTestRelease([{ name: 'x.bin', data: randomBytes(20_000) }], { segmentSize: 100_000 });
  const app = await startApp('s', []);
  try {
    const f = join(home, 's', 'Uebergabe.nzb');
    writeFileSync(f, rel.nzbXml);
    const second = spawnSync(BIN, ['--no-window', '--data', app.data, '--port', String(app.port), f], { timeout: 20_000 });
    assert.equal(second.status, 0, 'zweite Instanz endet sauber');
    const st = await api(app, 'GET', '/api/state');
    assert.equal(st.queue.length, 1);
    assert.equal(st.queue[0].name, 'Uebergabe');
    assert.ok(app.proc.exitCode === null, 'erste Instanz läuft weiter');
  } finally { await stopApp(app); }
});

test('MCP über stdio: initialize, tools/list, status', { skip }, async () => {
  const app = await startApp('m', []);
  try {
    const p = spawn(BIN, ['--mcp', '--data', app.data, '--port', String(app.port)], { stdio: ['pipe', 'pipe', 'pipe'] });
    procs.push(p);
    const rl = createInterface({ input: p.stdout! });
    const replies = new Map<number, any>();
    rl.on('line', (l) => { const m = JSON.parse(l); replies.set(m.id, m); });
    const call = async (id: number, method: string, params?: unknown) => {
      p.stdin!.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
      const t0 = Date.now();
      while (!replies.has(id)) { if (Date.now() - t0 > 15_000) throw new Error(`keine Antwort auf ${method}`); await sleep(20); }
      return replies.get(id);
    };
    const init = await call(1, 'initialize', { protocolVersion: '2025-06-18' });
    assert.equal(init.result.serverInfo.name, 'neobinz');
    p.stdin!.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
    const list = await call(2, 'tools/list');
    assert.equal(list.result.tools.length, 13);
    const st = await call(3, 'tools/call', { name: 'status', arguments: {} });
    assert.ok(!st.result.isError, JSON.stringify(st));
    assert.match(st.result.content[0].text, /^NeoBinz \d+\.\d+\.\d+/);
    assert.match(st.result.content[0].text, /Warteschlange ist leer/);
    p.stdin!.end();
    await new Promise((r) => p.once('exit', r));
  } finally { await stopApp(app); }
});

test('Aufräumen und „Dateien löschen“ (Rust)', { skip }, async () => {
  const data = randomBytes(300_000);
  const rel = makeTestRelease([{ name: 'film.mkv', data }, { name: 'film.nfo', data: Buffer.from('info') }], { segmentSize: 100_000 });
  const srv = await startMockNntp({ articles: rel.articles, username: 'u', password: 'p' });
  mocks.push(srv);
  const root = join(home, 'clean');
  const inc = join(root, 'inc');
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
  const app = await startApp('clean', [{ port: srv.port, priority: 0 }], (c) => { c.post.cleanupAll = true; });
  try {
    const cfg = await api(app, 'GET', '/api/config');
    assert.equal(cfg.post.cleanupAll, true, 'Einstellung wird gelesen');
    await addNzb(app, rel.nzbXml, 'Aufraeumen Test.nzb');
    const [h] = await waitHistory(app);
    assert.equal(h.status, 'done', await detail(app, h));
    assert.ok(readFileSync(join(h.path, 'film.mkv')).equals(data));
    assert.equal(existsSync(old), false, 'alter Versuch gelöscht');
    assert.ok(existsSync(join(other, 'keep.txt')), 'anderer Auftrag bleibt');
    assert.ok(existsSync(join(foreign, 'alt.nfo')), 'nicht übernommener fremder Ordner bleibt');
    assert.deepEqual(readdirSync(inc).sort(), ['Aufraeumen Test', 'Aufraeumen Test Extended.bbbbbbbbbbbb']);
    const r = await api(app, 'POST', `/api/history/${h.id}/delete-files`);
    assert.match(r.message, /Dateien gelöscht/);
    assert.equal(existsSync(h.path), false);
    assert.equal((await api(app, 'GET', '/api/state')).history.length, 0);
    const again = await fetch(`${app.base}/api/history/${h.id}/delete-files`, { method: 'POST', headers: { 'X-NeoBinz': '1' } });
    assert.equal(again.status, 404);
  } finally { await stopApp(app); }
});

test('Einstellungen übertragen zwischen Rust und Node (verschlüsselt)', { skip }, async () => {
  const { openSettingsFile } = await import('../src/settings-transfer.ts');
  const app = await startApp('transfer', [{ port: 1, priority: 0 }], (c) => { c.servers[0].password = 'rust-pw-1'; c.post.cleanupAll = true; });
  try {
    const file = await api(app, 'POST', '/api/settings/export', { sections: ['servers', 'post'], secrets: true, password: 'gemeinsam-123' });
    assert.equal(file.encrypted, true);
    assert.ok(!JSON.stringify(file).includes('rust-pw-1'));
    const o = await openSettingsFile(file, 'gemeinsam-123');
    assert.deepEqual(o.content?.sections, ['servers', 'post']);
    assert.equal(o.content?.settings.servers[0].password, 'rust-pw-1', 'Node entschlüsselt die Rust-Datei');
    assert.equal(o.content?.settings.post.cleanupAll, true);
    const bad = await fetch(`${app.base}/api/settings/import-preview`, { method: 'POST', headers: { 'X-NeoBinz': '1', 'Content-Type': 'application/json' }, body: JSON.stringify({ file, password: 'falsch-falsch' }) });
    assert.equal(bad.status, 400);
    const node = JSON.parse(readFileSync(new URL('./fixtures/settings-node.json', import.meta.url), 'utf8'));
    const p = await api(app, 'POST', '/api/settings/import-preview', { file: node, password: 'test-passwort-123' });
    assert.equal(p.counts.servers, 1);
    const r = await api(app, 'POST', '/api/settings/import', { file: node, password: 'test-passwort-123', sections: ['servers'] });
    assert.deepEqual(r.applied, ['servers']);
    assert.notEqual(r.config.servers[0].password, 'node-geheim', 'Antwort maskiert');
    const onDisk = JSON.parse(readFileSync(join(app.data, 'config.json'), 'utf8'));
    assert.equal(onDisk.servers[0].password, 'node-geheim', 'Rust übernimmt die Node-Datei');
    assert.equal(onDisk.post.cleanupAll, true, 'nicht gewählte Bereiche bleiben');
  } finally { await stopApp(app); }
});
