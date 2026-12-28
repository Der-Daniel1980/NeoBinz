// Black-Box-Test: startet das fertige Programm (NEOBINZ_BIN) gegen Mock-Usenet-Server
// und prüft es nur über seine HTTP-API, die SABnzbd-API und die MCP-Schnittstelle.
//   NEOBINZ_BIN=C:\…\neobinz.exe node --test tests/rust-binary.test.ts
import { fileURLToPath } from 'node:url';
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, readdirSync, rmSync, chmodSync, utimesSync, statSync, renameSync, copyFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { createServer } from 'node:net';
import { request as httpRequest } from 'node:http';
import { createInterface } from 'node:readline';

const { defaultConfig, serverConfig } = await import('./helpers/config.ts');
const { openSettings } = await import('./helpers/settings-file.ts');
const { startMockIndexer } = await import('./helpers/mock-indexer.ts');
const { startMockNntp } = await import('./helpers/mock-nntp.ts');
const { makeTestRelease } = await import('./helpers/make-nzb.ts');
const { startSwitchableProxy, startDroppingProxy } = await import('./helpers/rust-proxy.ts');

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

// Ports für NeoBinz und Weiterleiter nur aus 7100–7149 (nie 6790; 7150–7199 gehört install-port.test.ts), reihum.
// NEOBINZ_TEST_PORT0 verschiebt den Bereich, damit zwei Teilläufe (--test-name-pattern) gleichzeitig laufen können.
const PORT0 = Number(process.env.NEOBINZ_TEST_PORT0) || 7100;
let nextPort = Math.floor(Math.random() * 50);
async function freePort(): Promise<number> {
  for (let i = 0; i < 50; i++) {
    const p = PORT0 + (nextPort++ % 50);
    const ok = await new Promise<boolean>((res) => {
      const s = createServer();
      s.once('error', () => res(false));
      s.listen(p, '127.0.0.1', () => s.close(() => res(true)));
    });
    if (ok) return p;
  }
  throw new Error(`kein freier Port ab ${PORT0}`);
}
const isRoot = typeof process.getuid === 'function' && process.getuid() === 0;
/** Schreibschutz per chmod wirkt nicht als root und nicht bei Ordnern unter Windows. */
const noChmod = isRoot || process.platform === 'win32';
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

// NEOBINZ_TEST_FAST=1: kurze Backoffs (Server 1–4 s, Verbindungslimit 1–2 s, Fertigstellen 0,2–3,2 s)
function launch(app: Omit<App, 'proc'>, extra: string[] = [], fast = true): ChildProcess {
  const env = { ...process.env, NEOBINZ_TEST_FAST: fast ? '1' : '0' };
  const p = spawn(BIN, ['--no-window', '--data', app.data, '--port', String(app.port), ...extra], { stdio: ['ignore', 'pipe', 'pipe'], env });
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

async function startApp(sub: string, servers: Array<{ port: number; priority: number }>, tweak?: (c: any) => void, fast = true): Promise<App> {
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
  cfg.servers = servers.map((s, i) => serverConfig({ name: `S${i}`, port: s.port, priority: s.priority }));
  tweak?.(cfg);
  writeFileSync(join(data, 'config.json'), JSON.stringify(cfg, null, 2));
  const partial = { base: `http://127.0.0.1:${port}`, data, port, apiKey: cfg.ui.apiKey, dirs: { inc: cfg.downloadDir, done: cfg.completeDir } };
  const proc = launch(partial, [], fast);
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
    const st = await api(app, 'GET', '/api/stats');
    assert.equal(st.total.done, 1, 'Statistik zählt den fertigen Download');
    assert.equal(st.months.length, 1);
  } finally { await stopApp(app); }
  // nach dem Beenden steht alles in stats.json – auch die Bytes des letzten Takts
  const saved = JSON.parse(readFileSync(join(app.data, 'stats.json'), 'utf8'));
  const m: any = Object.values(saved.months)[0];
  assert.equal(m.done, 1);
  assert.ok(m.bytes >= 1_200_000, 'geladene Bytes gezählt (' + m.bytes + ')');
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
    c.servers = [serverConfig({ name: 'X', port: 1, password: 'sehrgeheim', enabled: false })];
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

test('0.9.0: Design lässt sich allein umschalten, Server und Passwort bleiben', { skip }, async () => {
  const app = await startApp('design', [{ port: 1, priority: 0 }], (c) => { delete c.ui.theme; c.servers[0].password = 'test-pw'; });
  try {
    const before = await api(app, 'GET', '/api/config');
    assert.equal(before.ui.theme, 'auto', 'Konfiguration vor 0.9.0: wie das System');
    const after = await api(app, 'PUT', '/api/config', { ui: { theme: 'dark' } });
    assert.deepEqual(after, { ...before, ui: { ...before.ui, theme: 'dark' } });
    const saved = JSON.parse(readFileSync(join(app.data, 'config.json'), 'utf8'));
    assert.deepEqual([saved.ui.theme, saved.servers[0].password], ['dark', 'test-pw']);
    const js = await fetch(`${app.base}/theme.js`);
    assert.match(js.headers.get('content-type') ?? '', /javascript/);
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

test('Einstellungen übertragen: Dateiformat (verschlüsselt) und Dateien der früheren Node-Ausgabe', { skip }, async () => {
  const app = await startApp('transfer', [{ port: 1, priority: 0 }], (c) => { c.servers[0].password = 'rust-pw-1'; c.post.cleanupAll = true; });
  try {
    const file = await api(app, 'POST', '/api/settings/export', { sections: ['servers', 'post'], secrets: true, password: 'gemeinsam-123' });
    assert.equal(file.encrypted, true);
    assert.ok(!JSON.stringify(file).includes('rust-pw-1'));
    const o = openSettings(file, 'gemeinsam-123');
    assert.deepEqual(o?.sections, ['servers', 'post']);
    assert.equal(o?.settings.servers[0].password, 'rust-pw-1');
    assert.equal(o?.settings.post.cleanupAll, true);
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

// ====================================================================== Korrekturen 0.6.1

async function waitFor<T>(what: string, fn: () => Promise<T | undefined | null | false>, ms = 30_000, app?: App): Promise<T> {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    const v = await fn();
    if (v) return v;
    await sleep(200);
  }
  const log = app ? (await api(app, 'GET', '/api/log')).map((l: any) => `${l.level} ${l.msg}`).join('\n') : '';
  throw new Error(`Zeitüberschreitung: ${what}\n${log}`);
}
const logLines = async (app: App): Promise<string[]> => (await api(app, 'GET', '/api/log')).map((l: any) => `${l.level} ${l.msg}`);
const failedSegs = (st: any): number => st.queue.reduce((a: number, j: any) => a + j.files.reduce((b: number, f: any) => b + f.segmentsFailed, 0), 0);

/** Ändert ein Datenbyte eines yEnc-Artikels: CRC stimmt danach nicht mehr. */
function corruptArticle(a: Buffer): Buffer {
  const b = Buffer.from(a);
  let line = 0;
  for (let i = 0; i < b.length - 2; i++) {
    if (b[i] === 0x0a) line++;
    const bad = (x: number) => x === 0x3d || x === 0x0d || x === 0x0a || x === 0x2e;
    if (line >= 2 && i > 0 && !bad(b[i]) && !bad(b[i - 1]) && !bad(b[i + 1])) {
      b[i] = b[i] === 0x41 ? 0x42 : 0x41;
      return b;
    }
  }
  throw new Error('keine Datenzeile gefunden');
}

test('K1: Server 10 s nicht erreichbar – kein Artikel FAILED, Job wird vollständig', { skip }, async () => {
  const data = randomBytes(600_000);
  const rel = makeTestRelease([{ name: 'a.bin', data }], { segmentSize: 50_000 });
  const srv = await startMockNntp({ articles: rel.articles, username: 'u', password: 'p' });
  mocks.push(srv);
  const proxy = await startSwitchableProxy(() => srv.port, await freePort(), false); // erst „aus“
  mocks.push(proxy);
  const app = await startApp('k1-outage', [{ port: proxy.port, priority: 0 }]);
  try {
    await addNzb(app, rel.nzbXml, 'Ausfall.nzb');
    const t0 = Date.now();
    while (Date.now() - t0 < 10_000) {
      const st = await api(app, 'GET', '/api/state');
      assert.equal(failedSegs(st), 0, 'während des Ausfalls wird nichts als fehlend abgehakt');
      assert.equal(st.history.length, 0, 'Job läuft nicht „fertig“ durch');
      await sleep(500);
    }
    await proxy.up();
    const [h] = await waitHistory(app, 1, 60_000);
    assert.equal(h.status, 'done', await detail(app, h));
    assert.ok(readFileSync(join(h.path, 'a.bin')).equals(data));
    assert.doesNotMatch(h.message, /repariert|unvollständig/);
    const log = await logLines(app);
    const warns = log.filter((l) => /^warn Server S0: .* – neuer Versuch in \d+ s$/.test(l));
    assert.equal(warns.length, 1, `genau eine Warnung je Fehlerserie:\n${log.join('\n')}`);
    assert.ok(log.includes('info Server S0: wieder erreichbar'), log.join('\n'));
  } finally { await stopApp(app); }
});

test('0.6.4: BODY 502 „Kontingent aufgebraucht“ – kein Artikel FAILED, Hinweis am Server, danach fertig', { skip }, async () => {
  const data = randomBytes(300_000);
  const rel = makeTestRelease([{ name: 'q.bin', data }], { segmentSize: 50_000 });
  const srv = await startMockNntp({ articles: rel.articles, username: 'u', password: 'p', bodyReply: '502 Download quota exceeded' });
  mocks.push(srv);
  const app = await startApp('quota', [{ port: srv.port, priority: 0 }]);
  try {
    await addNzb(app, rel.nzbXml, 'Kontingent.nzb');
    // früher nach 4 Antworten je Artikel FAILED, die Warteschlange scheiterte in Sekunden
    await waitFor('abgelehnte Abrufe', async () => srv.stats.bodyRequests >= 12, 30_000, app);
    const st = await api(app, 'GET', '/api/state');
    assert.equal(failedSegs(st), 0, 'Ablehnungen des Servers zählen nicht als fehlende Artikel');
    assert.equal(st.history.length, 0);
    assert.match(st.servers[0].lastError ?? '', /Server lehnt den Abruf ab \(502/);
    const log = await logLines(app);
    assert.equal(log.filter((l) => /^warn Server S0: Server lehnt den Abruf ab \(502.* – neuer Versuch in \d+ s$/.test(l)).length, 1, log.join('\n'));
    srv.opts.bodyReply = undefined;
    const [h] = await waitHistory(app, 1, 60_000);
    assert.equal(h.status, 'done', await detail(app, h));
    assert.ok(readFileSync(join(h.path, 'q.bin')).equals(data));
  } finally { await stopApp(app); }
});

test('0.6.4: Hauptserver lehnt ab (502 Kontingent), Backup hat noch nichts geliefert → Backup übernimmt', { skip }, async () => {
  const data = randomBytes(300_000);
  const rel = makeTestRelease([{ name: 'bk.bin', data }], { segmentSize: 50_000 });
  const main = await startMockNntp({ articles: rel.articles, username: 'u', password: 'p', bodyReply: '502 Download quota exceeded' });
  const backup = await startMockNntp({ articles: rel.articles, username: 'u', password: 'p' });
  mocks.push(main, backup);
  const app = await startApp('quota-backup', [{ port: main.port, priority: 0 }, { port: backup.port, priority: 1 }]);
  try {
    await addNzb(app, rel.nzbXml, 'Backup.nzb');
    const [h] = await waitHistory(app, 1, 60_000);
    assert.equal(h.status, 'done', await detail(app, h));
    assert.ok(readFileSync(join(h.path, 'bk.bin')).equals(data));
    const log = await logLines(app);
    assert.equal(log.filter((l) => l === 'warn Server S0: lehnt Abrufe ab – andere Server übernehmen').length, 1, log.join('\n'));
  } finally { await stopApp(app); }
});

test('K1: falsches Passwort über mehrere Backoff-Runden – kein Artikel FAILED', { skip }, async () => {
  const data = randomBytes(300_000);
  const rel = makeTestRelease([{ name: 'b.bin', data }], { segmentSize: 50_000 });
  const srv = await startMockNntp({ articles: rel.articles, username: 'u', password: 'p' });
  mocks.push(srv);
  const app = await startApp('k1-auth', [{ port: srv.port, priority: 0 }], (c) => { c.servers[0].password = 'falsch'; });
  try {
    await addNzb(app, rel.nzbXml, 'Passwort.nzb');
    await waitFor('erster Anmeldeversuch', async () => srv.stats.authAttempts >= 1, 30_000, app);
    const firstRound = srv.stats.authAttempts;
    // Backoff im Testmodus 1 s → 2 s → 4 s: in 8 s mindestens drei weitere Runden
    await sleep(8000);
    assert.ok(srv.stats.authAttempts > firstRound + 2, `mehrere Runden (${firstRound} → ${srv.stats.authAttempts})`);
    const st = await api(app, 'GET', '/api/state');
    assert.equal(failedSegs(st), 0);
    assert.equal(st.history.length, 0);
    const log = await logLines(app);
    assert.equal(log.filter((l) => /^warn Server S0: Anmeldung fehlgeschlagen .* – neuer Versuch in \d+ s$/.test(l)).length, 1, log.join('\n'));
    // Passwort korrigieren: der Job lädt vollständig
    const cfg = await api(app, 'GET', '/api/config');
    cfg.servers[0].password = 'p';
    await api(app, 'PUT', '/api/config', cfg);
    const [h] = await waitHistory(app, 1, 60_000);
    assert.equal(h.status, 'done', await detail(app, h));
    assert.ok(readFileSync(join(h.path, 'b.bin')).equals(data));
  } finally { await stopApp(app); }
});

test('K1: schreibgeschützter Job-Ordner pausiert alle Downloads, kein Artikel FAILED', { skip: skip || (noChmod && 'chmod wirkt hier nicht (root bzw. Windows)') }, async () => {
  const data = randomBytes(200_000);
  const rel = makeTestRelease([{ name: 'c.bin', data }], { segmentSize: 50_000 });
  const srv = await startMockNntp({ articles: rel.articles, username: 'u', password: 'p' });
  mocks.push(srv);
  const app = await startApp('k1-disk', [{ port: srv.port, priority: 0 }]);
  let jobDir = '';
  try {
    await api(app, 'POST', '/api/pause');
    const id = await addNzb(app, rel.nzbXml, 'Schreibschutz.nzb');
    jobDir = join(app.dirs.inc, `Schreibschutz.${id}`);
    mkdirSync(jobDir, { recursive: true });
    chmodSync(jobDir, 0o555);
    await api(app, 'POST', '/api/resume');
    const st = await waitFor('pausiert', async () => { const s = await api(app, 'GET', '/api/state'); return s.paused && s; }, 30_000, app);
    await sleep(1500);
    assert.equal(failedSegs(await api(app, 'GET', '/api/state')), 0, 'Plattenfehler zählt nicht gegen Artikel');
    assert.equal(st.history.length, 0);
    const log = await logLines(app);
    const lines = log.filter((l) => l.startsWith('error Schreibfehler: '));
    assert.equal(lines.length, 1, log.join('\n'));
    assert.match(lines[0], /– Downloads pausiert$/);
    assert.ok(!log.some((l) => /Server S0: .*neuer Versuch/.test(l)), 'Server wird nicht bestraft');
    chmodSync(jobDir, 0o755);
    await api(app, 'POST', '/api/resume');
    const [h] = await waitHistory(app, 1, 60_000);
    assert.equal(h.status, 'done', await detail(app, h));
    assert.ok(readFileSync(join(h.path, 'c.bin')).equals(data));
  } finally {
    if (jobDir && existsSync(jobDir)) chmodSync(jobDir, 0o755);
    await stopApp(app);
  }
});

test('H3: fehlende Artikel ohne par2 → Verlauf „failed“ mit „unvollständig“', { skip }, async () => {
  const rel = makeTestRelease([{ name: 'd.bin', data: randomBytes(300_000) }], { segmentSize: 100_000 });
  const partial = new Map(rel.articles);
  partial.delete([...rel.articles.keys()][1]);
  const srv = await startMockNntp({ articles: partial, username: 'u', password: 'p' });
  mocks.push(srv);
  const app = await startApp('h3-missing', [{ port: srv.port, priority: 0 }]);
  try {
    await addNzb(app, rel.nzbXml, 'Unvollstaendig.nzb');
    const [h] = await waitHistory(app);
    assert.equal(h.status, 'failed', h.message);
    assert.match(h.message, / – unvollständig: 1 Artikel fehlen bzw\. fehlerhaft, keine par2-Prüfung möglich$/);
    assert.doesNotMatch(h.message, /repariert/);
  } finally { await stopApp(app); }
});

test('H3: CRC-Fehler auf dem Hauptserver → Artikel kommt vom Backup, crc_errors bleibt 0', { skip }, async () => {
  const data = randomBytes(300_000);
  const rel = makeTestRelease([{ name: 'e.bin', data }], { segmentSize: 100_000 });
  const ids = [...rel.articles.keys()];
  const primaryArticles = new Map(rel.articles);
  primaryArticles.set(ids[1], corruptArticle(rel.articles.get(ids[1])!));
  const primary = await startMockNntp({ articles: primaryArticles, username: 'u', password: 'p' });
  const backup = await startMockNntp({ articles: rel.articles, username: 'u', password: 'p' });
  mocks.push(primary, backup);
  const app = await startApp('h3-crc', [{ port: primary.port, priority: 0 }, { port: backup.port, priority: 1 }]);
  try {
    await addNzb(app, rel.nzbXml, 'CRC.nzb');
    const [h] = await waitHistory(app);
    // ohne par2: ein übernommener CRC-Fehler würde den Job als „unvollständig“ scheitern lassen
    assert.equal(h.status, 'done', await detail(app, h));
    assert.ok(readFileSync(join(h.path, 'e.bin')).equals(data), 'fehlerfreie Daten vom Backup');
    assert.equal(backup.stats.bodyRequests, 1, 'Backup nur für den CRC-Artikel');
  } finally { await stopApp(app); }
});

test('H5: Backup wird deaktiviert, während ein Artikel auf ihn wartet → Job schließt ab', { skip }, async () => {
  const rel = makeTestRelease([{ name: 'f.bin', data: randomBytes(500_000) }], { segmentSize: 50_000 });
  const prim = new Map(rel.articles);
  prim.delete([...rel.articles.keys()][3]);
  const A = await startMockNntp({ articles: prim, username: 'u', password: 'p' });
  const B = await startMockNntp({ articles: rel.articles, username: 'u', password: 'p', maxConnections: 0, limitText: '502 Too many connections' });
  mocks.push(A, B);
  const app = await startApp('h5-hang', [{ port: A.port, priority: 0 }, { port: B.port, priority: 1 }], (c) => { c.servers[1].connections = 1; });
  try {
    await addNzb(app, rel.nzbXml, 'Haengt.nzb');
    // alles bis auf den fehlenden Artikel geladen, dieser liegt in „retry“ für Server B
    await waitFor('9 von 10 Artikeln', async () => {
      const st = await api(app, 'GET', '/api/state');
      return st.queue[0]?.files[0]?.segmentsDone === 9 && B.stats.limitRejects > 0;
    }, 30_000, app);
    const cfg = await api(app, 'GET', '/api/config');
    cfg.servers[1].enabled = false;
    await api(app, 'PUT', '/api/config', cfg);
    const [h] = await waitHistory(app, 1, 30_000);
    assert.equal(h.status, 'failed', 'ohne par2 unvollständig');
    assert.match(h.message, /unvollständig: 1 Artikel/);
  } finally { await stopApp(app); }
});

test('H7: Job-Ordner kurz schreibgeschützt → Datei wird danach doch fertiggestellt', { skip: skip || (noChmod && 'chmod wirkt hier nicht (root bzw. Windows)') }, async () => {
  const a = randomBytes(300_000);
  const b = randomBytes(1_200_000);
  const rel = makeTestRelease([{ name: 'a.bin', data: a }, { name: 'b.bin', data: b }], { segmentSize: 50_000 });
  const srv = await startMockNntp({ articles: rel.articles, username: 'u', password: 'p', latencyMs: 300 });
  mocks.push(srv);
  // ohne Testmodus: echte Wartezeiten 2 s, 4 s … – der Ordner ist nur 3 s gesperrt
  const app = await startApp('h7-short', [{ port: srv.port, priority: 0 }], (c) => { c.servers[0].connections = 2; c.post.par2 = false; c.post.extract = false; }, false);
  let jd = '';
  try {
    const id = await addNzb(app, rel.nzbXml, 'Kurz.nzb');
    jd = join(app.dirs.inc, `Kurz.${id}`);
    // erst sperren, wenn beide Teildateien existieren (sonst wäre es ein Schreibfehler beim Anlegen)
    await waitFor('Teildateien', async () => existsSync(jd) && readdirSync(jd).filter((n) => n.endsWith('.neobinz-part')).length >= 2 || existsSync(join(jd, 'a.bin')) && readdirSync(jd).some((n) => n.endsWith('.neobinz-part')), 30_000, app);
    chmodSync(jd, 0o555);
    await waitFor('Fehler beim Fertigstellen', async () => (await logLines(app)).some((l) => /^warn \[Kurz\] .*: konnte nicht fertiggestellt werden: .* – neuer Versuch in \d+ s$/.test(l)), 30_000, app);
    await sleep(3000);
    chmodSync(jd, 0o755);
    const [h] = await waitHistory(app, 1, 60_000);
    assert.equal(h.status, 'done', await detail(app, h));
    assert.ok(readFileSync(join(h.path, 'a.bin')).equals(a));
    assert.ok(readFileSync(join(h.path, 'b.bin')).equals(b));
    assert.ok(!readdirSync(h.path).some((n) => n.endsWith('.neobinz-part')));
  } finally {
    if (jd && existsSync(jd)) chmodSync(jd, 0o755);
    await stopApp(app);
  }
});

test('H7: Job-Ordner dauerhaft schreibgeschützt → Job endet „failed“ statt zu hängen', { skip: skip || (noChmod && 'chmod wirkt hier nicht (root bzw. Windows)') }, async () => {
  const rel = makeTestRelease([{ name: 'g.bin', data: randomBytes(600_000) }], { segmentSize: 50_000 });
  const srv = await startMockNntp({ articles: rel.articles, username: 'u', password: 'p', latencyMs: 200 });
  mocks.push(srv);
  const app = await startApp('h7-perm', [{ port: srv.port, priority: 0 }], (c) => { c.servers[0].connections = 1; c.post.par2 = false; c.post.extract = false; });
  let jd = '';
  try {
    const id = await addNzb(app, rel.nzbXml, 'Dauerhaft.nzb');
    jd = join(app.dirs.inc, `Dauerhaft.${id}`);
    await waitFor('Teildatei', async () => existsSync(jd) && readdirSync(jd).some((n) => n.endsWith('.neobinz-part')), 30_000, app);
    chmodSync(jd, 0o555);
    const [h] = await waitHistory(app, 1, 60_000);
    assert.equal(h.status, 'failed', h.message);
    assert.match(h.message, /g\.bin: konnte nicht fertiggestellt werden: /);
  } finally {
    if (jd && existsSync(jd)) chmodSync(jd, 0o755);
    await stopApp(app);
  }
});

test('M5: 130 × „ä“ + „.mkv“ und langer Jobname → fertig mit gekürzten Namen', { skip }, async () => {
  const data = randomBytes(150_000);
  const long = 'ä'.repeat(130) + '.mkv';
  const rel = makeTestRelease([{ name: long, data }], { segmentSize: 100_000 });
  const srv = await startMockNntp({ articles: rel.articles, username: 'u', password: 'p' });
  mocks.push(srv);
  const app = await startApp('m5-long', [{ port: srv.port, priority: 0 }]);
  try {
    await addNzb(app, rel.nzbXml, 'Ö'.repeat(130) + '.nzb');
    const [h] = await waitHistory(app);
    assert.equal(h.status, 'done', await detail(app, h));
    const files = readdirSync(h.path);
    assert.equal(files.length, 1, String(files));
    assert.ok(Buffer.byteLength(files[0]) <= 240 && files[0].endsWith('.mkv'), files[0]);
    assert.equal(files[0], 'ä'.repeat(118) + '.mkv');
    assert.ok(readFileSync(join(h.path, files[0])).equals(data));
    assert.ok(Buffer.byteLength(h.name) <= 240, 'Jobname gekürzt');
  } finally { await stopApp(app); }
});

for (const cleanupAll of [false, true]) {
  test(`K2: movie.mkv + subs.7z${cleanupAll ? ' mit cleanupAll' : ''} → beide Inhalte im Ziel`, { skip: skip || (!has7z && '7-Zip fehlt') }, async () => {
    const src = mkdtempSync(join(home, 'mixed-'));
    writeFileSync(join(src, 'subs.srt'), '1\n00:00 Hallo\n');
    assert.equal(spawnSync(SEVENZIP, ['a', '-t7z', 'subs.7z', 'subs.srt'], { cwd: src }).status, 0, '7z erstellen');
    const movie = randomBytes(220_000);
    const rel = makeTestRelease([{ name: 'movie.mkv', data: movie }, { name: 'subs.7z', data: readFileSync(join(src, 'subs.7z')) }], { segmentSize: 100_000 });
    const srv = await startMockNntp({ articles: rel.articles, username: 'u', password: 'p' });
    mocks.push(srv);
    const app = await startApp(`k2-${cleanupAll}`, [{ port: srv.port, priority: 0 }], (c) => { c.post.cleanupAll = cleanupAll; });
    try {
      await addNzb(app, rel.nzbXml, 'Gemischt.nzb');
      const [h] = await waitHistory(app);
      assert.equal(h.status, 'done', await detail(app, h));
      assert.ok(readFileSync(join(h.path, 'movie.mkv')).equals(movie), `movie.mkv im Ziel: ${readdirSync(h.path)}`);
      assert.equal(readFileSync(join(h.path, 'subs.srt'), 'utf8'), '1\n00:00 Hallo\n');
    } finally { await stopApp(app); }
  });
}

test('H4: „alles aufräumen“ lässt fremde Ordner mit gleichem Namensanfang in Ruhe', { skip }, async () => {
  const files = makeRelease(1_000_000);
  const rel = makeTestRelease(files, { segmentSize: 100_000 });
  const srv = await startMockNntp({ articles: rel.articles, username: 'u', password: 'p' });
  mocks.push(srv);
  const inc = join(home, 'h4', 'inc');
  mkdirSync(join(inc, 'Film.Sammlung', 'sub'), { recursive: true });
  writeFileSync(join(inc, 'Film.Sammlung', 'privat.txt'), 'meins');
  writeFileSync(join(inc, 'Film.Sammlung', 'sub', 'tief.txt'), 'meins');
  mkdirSync(join(inc, 'Film.2023.German.0123456789ab'), { recursive: true });
  writeFileSync(join(inc, 'Film.2023.German.0123456789ab', 'anderer.mkv'), 'x'.repeat(1000));
  const app = await startApp('h4', [{ port: srv.port, priority: 0 }], (c) => { c.post.cleanupAll = true; });
  try {
    await addNzb(app, rel.nzbXml, 'Film.nzb');
    const [h] = await waitHistory(app);
    assert.equal(h.status, 'done', await detail(app, h));
    assert.ok(readFileSync(join(h.path, 'film.mkv')).equals(files[0].data));
    assert.equal(readFileSync(join(inc, 'Film.Sammlung', 'privat.txt'), 'utf8'), 'meins');
    assert.ok(existsSync(join(inc, 'Film.Sammlung', 'sub', 'tief.txt')));
    assert.ok(existsSync(join(inc, 'Film.2023.German.0123456789ab', 'anderer.mkv')), 'fremder NeoBinz-Ordner bleibt');
  } finally { await stopApp(app); }
});

// --------------------------------------------------------------- BUG-001: überwachter Ordner
const WATCH_NZB = makeTestRelease([{ name: 'w.bin', data: randomBytes(1000) }], { segmentSize: 100_000 }).nzbXml;

function watchSetup(sub: string): { watch: string; tweak: (c: any) => void } {
  const watch = join(home, sub, 'watch');
  mkdirSync(watch, { recursive: true });
  return { watch, tweak: (c: any) => { c.watchDir = watch; } };
}
function dropNzb(watch: string, name: string, xml: string = WATCH_NZB): void {
  const p = join(watch, name);
  writeFileSync(p, xml);
  const old = new Date(Date.now() - 10_000);
  utimesSync(p, old, old); // älter als 2 s → wird sofort übernommen
}
const savedNzbs = (app: App): number => (existsSync(join(app.data, 'nzb')) ? readdirSync(join(app.data, 'nzb')).length : 0);

test('BUG-001: Verzeichnis „test.nzb.hinzugefuegt“ blockiert das Umbenennen → genau ein Import', { skip }, async () => {
  const { watch, tweak } = watchSetup('w-dir');
  dropNzb(watch, 'test.nzb');
  mkdirSync(join(watch, 'test.nzb.hinzugefuegt'));
  const app = await startApp('w-dir', [], tweak);
  try {
    await waitFor('Import', async () => savedNzbs(app) >= 1, 20_000, app);
    await sleep(11_000); // mindestens zwei weitere Durchläufe (alle 5 s)
    const st = await api(app, 'GET', '/api/state');
    assert.equal(st.queue.length, 1, 'genau ein Import');
    assert.equal(savedNzbs(app), 1);
    // Ausweichname (Nachtrag A3)
    assert.deepEqual(readdirSync(watch).sort(), ['test.nzb.hinzugefuegt', 'test.nzb.hinzugefuegt.1']);
    const log = await logLines(app);
    assert.ok(!log.some((l) => l.startsWith('error Überwachter Ordner')), 'kein Fehler – der Import hat geklappt');
  } finally { await stopApp(app); }
});

test('BUG-001: schreibgeschützter Ordner → kein Import, genau eine Warnung', { skip: skip || (noChmod && 'chmod wirkt hier nicht (root bzw. Windows)') }, async () => {
  const { watch, tweak } = watchSetup('w-ro');
  dropNzb(watch, 'test.nzb');
  chmodSync(watch, 0o555);
  const app = await startApp('w-ro', [], tweak);
  try {
    await waitFor('Warnung', async () => (await logLines(app)).some((l) => l.includes('kann nicht umbenannt werden')), 20_000, app);
    await sleep(11_000);
    assert.equal((await api(app, 'GET', '/api/state')).queue.length, 0, 'nichts importiert');
    assert.equal(savedNzbs(app), 0);
    const log = await logLines(app);
    const w = log.filter((l) => l.startsWith('warn Überwachter Ordner: test.nzb: kann nicht umbenannt werden ('));
    assert.equal(w.length, 1, log.join('\n'));
    assert.match(w[0], /\) – NZB wird nicht übernommen$/);
  } finally {
    chmodSync(watch, 0o755);
    await stopApp(app);
  }
});

test('BUG-001: Neustart importiert nichts erneut, Absturzrest wird einmal übernommen', { skip }, async () => {
  const { watch, tweak } = watchSetup('w-restart');
  dropNzb(watch, 'eins.nzb');
  const app = await startApp('w-restart', [], tweak);
  let app2: App | null = null;
  try {
    await waitFor('Import', async () => existsSync(join(watch, 'eins.nzb.hinzugefuegt')), 20_000, app);
    assert.equal((await api(app, 'GET', '/api/state')).queue.length, 1);
    await stopApp(app);
    // Rest eines Absturzes zwischen Umbenennen und Import
    writeFileSync(join(watch, 'zwei.nzb.wird-hinzugefuegt'), WATCH_NZB);
    app2 = { ...app, proc: launch(app) };
    await waitPing(app2.base);
    await waitFor('Absturzrest übernommen', async () => existsSync(join(watch, 'zwei.nzb.hinzugefuegt')), 20_000, app2);
    await sleep(11_000);
    const st = await api(app2, 'GET', '/api/state');
    assert.equal(st.queue.length, 2, st.queue.map((j: any) => j.name).join(', '));
    assert.deepEqual(st.queue.map((j: any) => j.name).sort(), ['eins', 'zwei']);
    assert.deepEqual(readdirSync(watch).sort(), ['eins.nzb.hinzugefuegt', 'zwei.nzb.hinzugefuegt']);
  } finally { await stopApp(app2 ?? app); }
});

// --------------------------------------------------------------- BUG-002: Speichern mit Wiederholung
test('BUG-002: Datenordner kurz schreibgeschützt → Pause landet trotzdem in queue.json', { skip: skip || (noChmod && 'chmod wirkt hier nicht (root bzw. Windows)') }, async () => {
  const app = await startApp('save', []);
  try {
    const id = await addNzb(app, WATCH_NZB, 'Speichern.nzb');
    const q = join(app.data, 'queue.json');
    const job = () => { try { return JSON.parse(readFileSync(q, 'utf8')).jobs.find((j: any) => j.id === id); } catch { return undefined; } };
    await waitFor('Job gespeichert', async () => job(), 15_000, app);
    assert.equal(job().paused, false);
    chmodSync(app.data, 0o555);
    try {
      await api(app, 'POST', `/api/jobs/${id}/pause`);
      await waitFor('Speicherfehler', async () => (await logLines(app)).some((l) => l.startsWith('error Speichern fehlgeschlagen: ')), 15_000, app);
    } finally { chmodSync(app.data, 0o755); }
    const t0 = Date.now();
    await waitFor('paused=true in queue.json', async () => job()?.paused === true, 10_000, app);
    assert.ok(Date.now() - t0 <= 10_000);
    const log = await logLines(app);
    assert.equal(log.filter((l) => l.startsWith('error Speichern fehlgeschlagen')).length, 1, 'nur der erste Fehler');
    assert.ok(log.some((l) => /^info Speichern wieder möglich \(nach \d+ Fehlversuchen\)$/.test(l)), log.join('\n'));
    // 0.9.0: beim Sperren angefangene tmp-Dateien (auch history.json) verschwinden nach dem nächsten Speichern
    await waitFor('keine tmp-Reste', async () => !readdirSync(app.data).some((n) => n.endsWith('.tmp')), 5_000, app);
    const saved = JSON.parse(readFileSync(q, 'utf8'));
    assert.ok(Array.isArray(saved.serverIds), 'queue.json enthält serverIds');
  } finally { await stopApp(app); }
});

test('BUG-002: tmp-Reste im Datenordner werden beim Start gelöscht', { skip }, async () => {
  const root = join(home, 'tmprest', 'data');
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, 'queue.json.4242.3.tmp'), '{');
  writeFileSync(join(root, 'notiz.tmp'), 'bleibt');
  const app = await startApp('tmprest', []);
  try {
    assert.equal(existsSync(join(app.data, 'queue.json.4242.3.tmp')), false);
    assert.equal(existsSync(join(app.data, 'notiz.tmp')), true, 'fremde Dateien bleiben');
  } finally { await stopApp(app); }
});

// --------------------------------------------------------------- H6: keine Geheimnisse im Protokoll
test('H6: fehlschlagendes addurl schreibt weder API- noch Indexer-Schlüssel ins Protokoll', { skip }, async () => {
  const app = await startApp('h6', []);
  try {
    const target = 'http://127.0.0.1:1/x?apikey=FREMD';
    const r = await fetch(`${app.base}/api?mode=addurl&output=json&apikey=${app.apiKey}&name=${encodeURIComponent(target)}`);
    assert.ok(r.status >= 400 || (await r.clone().json()).status === false, `HTTP ${r.status}`);
    await r.text();
    await waitFor('Fehlerzeile', async () => (await logLines(app)).some((l) => l.startsWith('error HTTP GET /api')), 10_000, app);
    await sleep(500); // neobinz.log wird asynchron geschrieben
    const log = JSON.stringify(await api(app, 'GET', '/api/log'));
    const file = readFileSync(join(app.data, 'neobinz.log'), 'utf8');
    for (const [where, text] of [['/api/log', log], ['neobinz.log', file]] as const) {
      assert.ok(!text.includes(app.apiKey), `API-Schlüssel in ${where}`);
      assert.ok(!text.includes('FREMD'), `Indexer-Schlüssel in ${where}`);
    }
  } finally { await stopApp(app); }
});

// ====================================================================== Nachtrag A (0.6.1)

test('A2: config.json fehlt, .bak vorhanden → Sicherung wird benutzt (auch queue/history)', { skip }, async () => {
  const data = randomBytes(120_000);
  const rel = makeTestRelease([{ name: 'h.bin', data }], { segmentSize: 60_000 });
  const srv = await startMockNntp({ articles: rel.articles, username: 'u', password: 'p' });
  mocks.push(srv);
  const app = await startApp('a2-bak', [{ port: srv.port, priority: 0 }], (c) => { c.servers[0].name = 'MeinServer'; });
  let app2: App | null = null;
  try {
    await addNzb(app, rel.nzbXml, 'Fertig.nzb');
    await waitHistory(app);
    await api(app, 'POST', '/api/pause');
    const id = await addNzb(app, rel.nzbXml, 'Wartet.nzb');
    await stopApp(app);
    // nur noch die Sicherungen da (z. B. Absturz zwischen den beiden Umbenennungen)
    for (const n of ['config.json', 'queue.json', 'history.json']) {
      const p = join(app.data, n);
      rmSync(`${p}.bak`, { force: true });
      writeFileSync(`${p}.bak`, readFileSync(p));
      rmSync(p);
    }
    app2 = { ...app, proc: launch(app) };
    await waitPing(app2.base);
    const cfg = await api(app2, 'GET', '/api/config');
    assert.deepEqual(cfg.servers.map((x: any) => x.name), ['MeinServer'], 'keine Standardkonfiguration');
    const st = await api(app2, 'GET', '/api/state');
    assert.deepEqual(st.queue.map((j: any) => j.id), [id]);
    assert.equal(st.history.length, 1);
    assert.equal(st.paused, true);
    // nicht mit der Standardkonfiguration überschrieben
    const p = join(app.data, 'config.json');
    if (existsSync(p)) assert.equal(JSON.parse(readFileSync(p, 'utf8')).servers.length, 1);
    assert.equal(JSON.parse(readFileSync(`${p}.bak`, 'utf8')).servers[0].name, 'MeinServer');
  } finally { await stopApp(app2 ?? app); }
});

test('A3: Archivieren scheitert → watch-imported.json, Neustart importiert nicht erneut', { skip: skip || (noChmod && 'chmod wirkt hier nicht (root bzw. Windows)') }, async () => {
  // 0.6.3: Ausweichnamen ohne Grenze – das Archivieren scheitert hier am schreibgeschützten Ordner.
  // Datenordner erst schreibgeschützt, damit die Quittung bis dahin wartet (Archiv erst nach dem Speichern).
  const { watch, tweak } = watchSetup('a3');
  const app = await startApp('a3', [], tweak);
  let app2: App | null = null;
  try {
    chmodSync(app.data, 0o555);
    try {
      dropNzb(watch, 'test.nzb');
      await waitFor('Markierung', async () => existsSync(join(watch, 'test.nzb.wird-hinzugefuegt')), 20_000, app);
      await waitFor('Speicherfehler', async () => (await logLines(app)).some((l) => l.startsWith('error Speichern fehlgeschlagen: ')), 15_000, app);
      chmodSync(watch, 0o555);
    } finally { chmodSync(app.data, 0o755); }
    try {
      await waitFor('Warnung', async () => (await logLines(app)).some((l) => l.startsWith('warn Überwachter Ordner: test.nzb: übernommen, aber nicht umbenannt (')), 30_000, app);
    } finally { chmodSync(watch, 0o755); }
    const w = (await logLines(app)).find((l) => l.startsWith('warn Überwachter Ordner: test.nzb: übernommen'))!;
    assert.match(w, /\) – bleibt als test\.nzb\.wird-hinzugefuegt liegen$/);
    assert.ok(existsSync(join(watch, 'test.nzb.wird-hinzugefuegt')));
    assert.deepEqual(readdirSync(watch).filter((n) => n.endsWith('.neobinz-tmp')), [], 'keine tmp-Reste');
    const list = JSON.parse(readFileSync(join(app.data, 'watch-imported.json'), 'utf8'));
    assert.equal(list.length, 1);
    assert.ok(list[0].path.endsWith('test.nzb.wird-hinzugefuegt') && list[0].size > 0 && list[0].mtime > 0, JSON.stringify(list));
    assert.equal((await api(app, 'GET', '/api/state')).queue.length, 1);
    await stopApp(app);
    app2 = { ...app, proc: launch(app) };
    await waitPing(app2.base);
    await sleep(7000);
    assert.equal((await api(app2, 'GET', '/api/state')).queue.length, 1, 'genau ein Import auch nach dem Neustart');
    assert.equal(savedNzbs(app2), 1);
  } finally { await stopApp(app2 ?? app); }
});

/** Job pausiert anlegen, stoppen und in queue.json als „fertig, aber nie umbenannt“ markieren. */
async function unnamedFinishedJob(sub: string, withFinalFile: boolean): Promise<{ app: App; data: Buffer }> {
  const data = randomBytes(150_000);
  const rel = makeTestRelease([{ name: 'k.bin', data }], { segmentSize: 50_000 });
  const srv = await startMockNntp({ articles: rel.articles, username: 'u', password: 'p' });
  mocks.push(srv);
  const app = await startApp(sub, [{ port: srv.port, priority: 0 }], (c) => { c.post.par2 = false; c.post.extract = false; });
  await api(app, 'POST', '/api/pause');
  const id = await addNzb(app, rel.nzbXml, 'Unbenannt.nzb');
  const q = join(app.data, 'queue.json');
  await waitFor('gespeichert', async () => existsSync(q) && JSON.parse(readFileSync(q, 'utf8')).jobs?.some((j: any) => j.id === id), 15_000, app);
  await stopApp(app);
  const saved = JSON.parse(readFileSync(q, 'utf8'));
  const job = saved.jobs.find((j: any) => j.id === id);
  const f = job.files[0];
  const n = Buffer.from(f.status, 'base64').length;
  f.status = Buffer.alloc(n, 2).toString('base64'); // alle DONE
  f.finished = true;
  delete f.finalName;
  f.fileSize = data.length;
  saved.paused = false;
  writeFileSync(q, JSON.stringify(saved));
  mkdirSync(job.dir, { recursive: true });
  for (const x of readdirSync(job.dir)) if (x.endsWith('.neobinz-part')) rmSync(join(job.dir, x));
  if (withFinalFile) writeFileSync(join(job.dir, 'k.bin'), data);
  const app2 = { ...app, proc: launch(app) };
  await waitPing(app2.base);
  return { app: app2, data };
}

test('A4: fertig ohne finalName, Teildatei fehlt, fertige Datei liegt da → übernommen', { skip }, async () => {
  const { app, data } = await unnamedFinishedJob('a4-ok', true);
  try {
    const [h] = await waitHistory(app, 1, 30_000);
    assert.equal(h.status, 'done', await detail(app, h));
    assert.ok(readFileSync(join(h.path, 'k.bin')).equals(data));
  } finally { await stopApp(app); }
});

test('A4: fertig ohne finalName, weder Teil- noch fertige Datei → „Teildatei fehlt“ ohne Wiederholungen', { skip }, async () => {
  const { app } = await unnamedFinishedJob('a4-fehlt', false);
  try {
    const [h] = await waitHistory(app, 1, 30_000);
    assert.equal(h.status, 'failed', h.message);
    assert.match(h.message, /k\.bin: konnte nicht fertiggestellt werden: Teildatei fehlt/);
    assert.ok(!(await logLines(app)).some((l) => l.includes('neuer Versuch in')), 'keine Wiederholungen');
  } finally { await stopApp(app); }
});

test('A7: Verbindungslimit sperrt nur neue Verbindungen – verbundene laden weiter', { skip }, async () => {
  const data = randomBytes(1_200_000);
  const rel = makeTestRelease([{ name: 'l.bin', data }], { segmentSize: 40_000 });
  const srv = await startMockNntp({ articles: rel.articles, username: 'u', password: 'p', latencyMs: 100, maxConnections: 2, limitText: '502 Too many connections' });
  mocks.push(srv);
  // ohne Testmodus: Sperre nach dem Limit 20–40 s
  const app = await startApp('a7', [{ port: srv.port, priority: 0 }], (c) => { c.post.par2 = false; c.post.extract = false; }, false);
  try {
    const t0 = Date.now();
    await addNzb(app, rel.nzbXml, 'Limit.nzb');
    const [h] = await waitHistory(app, 1, 60_000);
    assert.equal(h.status, 'done', await detail(app, h));
    assert.ok(srv.stats.limitRejects > 0, 'Limit wurde erreicht');
    assert.ok(Date.now() - t0 < 15_000, `trotz Sperre weitergeladen (${Date.now() - t0} ms)`);
    assert.ok(readFileSync(join(h.path, 'l.bin')).equals(data));
  } finally { await stopApp(app); }
});

test('A8: Backup dauerhaft nicht erreichbar → fehlender Artikel wird nach der Frist FAILED', { skip }, async () => {
  const rel = makeTestRelease([{ name: 'm.bin', data: randomBytes(400_000) }], { segmentSize: 50_000 });
  const prim = new Map(rel.articles);
  prim.delete([...rel.articles.keys()][2]);
  const A = await startMockNntp({ articles: prim, username: 'u', password: 'p' });
  mocks.push(A);
  const dead = await startSwitchableProxy(() => A.port, await freePort(), false); // nie erreichbar
  mocks.push(dead);
  const app = await startApp('a8', [{ port: A.port, priority: 0 }, { port: dead.port, priority: 1 }]);
  try {
    await addNzb(app, rel.nzbXml, 'Tot.nzb');
    const [h] = await waitHistory(app, 1, 45_000);
    assert.equal(h.status, 'failed', 'ohne par2 unvollständig');
    assert.match(h.message, /unvollständig: 1 Artikel/);
    const log = await logLines(app);
    assert.equal(log.filter((l) => l === 'warn Server S1: seit 30 min nicht nutzbar – wird für fehlende Artikel übersprungen').length, 1, log.join('\n'));
  } finally { await stopApp(app); }
});

test('A8: alle Server ausgefallen → nur warten, nichts wird FAILED', { skip }, async () => {
  const rel = makeTestRelease([{ name: 'n.bin', data: randomBytes(200_000) }], { segmentSize: 50_000 });
  const A = await startMockNntp({ articles: rel.articles, username: 'u', password: 'p' });
  mocks.push(A);
  const p0 = await startSwitchableProxy(() => A.port, await freePort(), false);
  const p1 = await startSwitchableProxy(() => A.port, await freePort(), false);
  mocks.push(p0, p1);
  const app = await startApp('a8-alle', [{ port: p0.port, priority: 0 }, { port: p1.port, priority: 1 }]);
  try {
    await addNzb(app, rel.nzbXml, 'Alle.nzb');
    await sleep(9000); // dreimal die Testfrist
    const st = await api(app, 'GET', '/api/state');
    assert.equal(failedSegs(st), 0);
    assert.equal(st.history.length, 0);
    assert.ok(!(await logLines(app)).some((l) => l.includes('nicht nutzbar')));
    await p0.up();
    const [h] = await waitHistory(app, 1, 30_000);
    assert.equal(h.status, 'done', await detail(app, h));
  } finally { await stopApp(app); }
});

test('A9: Server trennt bei einem Artikel nach BODY → Artikelfehler statt Endlosschleife', { skip }, async () => {
  const rel = makeTestRelease([{ name: 'o.bin', data: randomBytes(400_000) }], { segmentSize: 50_000 });
  const bad = [...rel.articles.keys()][3];
  const A = await startMockNntp({ articles: rel.articles, username: 'u', password: 'p' });
  mocks.push(A);
  const drop = await startDroppingProxy(A.port, await freePort(), [bad]);
  mocks.push(drop);
  const app = await startApp('a9', [{ port: drop.port, priority: 0 }]);
  try {
    await addNzb(app, rel.nzbXml, 'Trennt.nzb');
    const [h] = await waitHistory(app, 1, 45_000);
    assert.equal(h.status, 'failed', 'ohne par2 unvollständig');
    assert.match(h.message, /unvollständig: 1 Artikel/);
    assert.ok(drop.drops() >= 4 && drop.drops() < 20, `begrenzte Versuche (${drop.drops()})`);
  } finally { await stopApp(app); }
});

test('A10: globale Pause landet in queue.json', { skip }, async () => {
  const app = await startApp('a10', []);
  try {
    const q = join(app.data, 'queue.json');
    await api(app, 'POST', '/api/pause');
    await waitFor('paused=true in queue.json', async () => existsSync(q) && JSON.parse(readFileSync(q, 'utf8')).paused === true, 10_000, app);
    await api(app, 'POST', '/api/resume');
    await waitFor('paused=false in queue.json', async () => JSON.parse(readFileSync(q, 'utf8')).paused === false, 10_000, app);
  } finally { await stopApp(app); }
});

test('0.6.2: Importmarkierung erst nach Queue-Speicherung, lange Namen, kein Überschreiben', { skip }, async () => {
  const { watch, tweak } = watchSetup('w-batch');
  const old = join(watch, 'test.nzb.hinzugefuegt');
  writeFileSync(old, 'bestehend');
  dropNzb(watch, 'test.nzb');
  dropNzb(watch, 'ä'.repeat(120) + '.nzb');
  const app = await startApp('w-batch', [], tweak);
  try {
    await waitFor('Archiviert', async () => existsSync(old + '.1'), 15_000, app);
    assert.equal(readFileSync(old, 'utf8'), 'bestehend');
    assert.equal(JSON.parse(readFileSync(join(app.data, 'queue.json'), 'utf8')).jobs.length, 2);
    assert.equal(readdirSync(watch).filter(n => n.endsWith('.nzb')).length, 0);
  } finally { await stopApp(app); }
});

// ====================================================================== 0.6.3 (Prüfbericht 0.6.2)
/** mtime wie in Quittung und watch-imported.json: ganze ms, abgerundet aus ns. */
const markId = (p: string) => {
  const st = statSync(p, { bigint: true });
  return { path: p, size: Number(st.size), mtime: Number(st.mtimeNs / 1_000_000n) };
};
const watchLog = async (app: App) => (await logLines(app)).filter((l) => !l.startsWith('info') && l.includes('Überwachter Ordner'));
const readQueue = (app: App) => JSON.parse(readFileSync(join(app.data, 'queue.json'), 'utf8'));

/** Nachgestellter Absturz nach dem Speichern, vor dem Archivieren: Job in queue.json, Markierung, Quittung mit jobId. */
async function crashAfterSave(sub: string): Promise<{ app: App; watch: string; jobId: string; marker: string; archive: string }> {
  const { watch, tweak } = watchSetup(sub);
  dropNzb(watch, 'test.nzb');
  const app = await startApp(sub, [], tweak);
  const archive = join(watch, 'test.nzb.hinzugefuegt');
  await waitFor('Archiviert', async () => existsSync(archive), 20_000, app);
  await stopApp(app);
  const q = readQueue(app);
  assert.equal(q.jobs.length, 1);
  const marker = join(watch, 'test.nzb.wird-hinzugefuegt');
  renameSync(archive, marker);
  q.watchPending = [{ ...markId(marker), jobId: q.jobs[0].id }];
  writeFileSync(join(app.data, 'queue.json'), JSON.stringify(q));
  return { app, watch, jobId: q.jobs[0].id, marker, archive };
}

test('0.6.3 B10: Absturz nach dem Speichern – Quittung beim Start → kein Doppelimport, danach archiviert', { skip }, async () => {
  const { app, watch, jobId } = await crashAfterSave('b10-crash');
  const app2 = { ...app, proc: launch(app) };
  try {
    await waitPing(app2.base);
    await waitFor('Archiviert', async () => existsSync(join(watch, 'test.nzb.hinzugefuegt')), 15_000, app2);
    await sleep(6000);
    assert.deepEqual((await api(app2, 'GET', '/api/state')).queue.map((j: any) => j.id), [jobId], 'kein zweiter Import');
    assert.deepEqual(readdirSync(watch), ['test.nzb.hinzugefuegt']);
    assert.equal(savedNzbs(app2), 1);
    assert.deepEqual(await watchLog(app2), []);
    await waitFor('Quittung entfernt', async () => readQueue(app2).watchPending?.length === 0, 10_000, app2);
  } finally { await stopApp(app2); }
});

test('0.6.3 B2: Quittung, aber NZB-Kopie fehlt → beim Start erneut übernommen (ein Auftrag)', { skip }, async () => {
  const { app, watch, jobId } = await crashAfterSave('b2-missing');
  rmSync(join(app.data, 'nzb', `${jobId}.nzb`));
  const app2 = { ...app, proc: launch(app) };
  try {
    await waitPing(app2.base);
    await waitFor('Archiviert', async () => existsSync(join(watch, 'test.nzb.hinzugefuegt')), 15_000, app2);
    await sleep(6000);
    const q = (await api(app2, 'GET', '/api/state')).queue;
    assert.equal(q.length, 1, 'genau ein Auftrag');
    assert.notEqual(q[0].id, jobId);
    assert.equal(savedNzbs(app2), 1);
    assert.deepEqual(readdirSync(watch), ['test.nzb.hinzugefuegt']);
    const log = await logLines(app2);
    assert.equal(log.filter((l) => l === 'info Überwachter Ordner: test.nzb: Auftrag fehlte nach Neustart – wird erneut übernommen').length, 1, log.join('\n'));
  } finally { await stopApp(app2); }
});

test('0.6.3 B5: identisches Archiv liegt schon da, Markierung noch auch → Markierung weg, kein .1', { skip }, async () => {
  const { app, watch, jobId, marker, archive } = await crashAfterSave('b5-same');
  copyFileSync(marker, archive); // Absturz zwischen Link und Löschen (ohne Hardlink: Kopie)
  const app2 = { ...app, proc: launch(app) };
  try {
    await waitPing(app2.base);
    await waitFor('Markierung weg', async () => !existsSync(marker), 15_000, app2);
    await sleep(6000);
    assert.deepEqual(readdirSync(watch), ['test.nzb.hinzugefuegt']);
    assert.deepEqual((await api(app2, 'GET', '/api/state')).queue.map((j: any) => j.id), [jobId]);
  } finally { await stopApp(app2); }
});

test('0.6.3 B1: 13× dieselbe latest.nzb → 13 Aufträge und 13 Archive, ohne Meldung', { skip }, async () => {
  const { watch, tweak } = watchSetup('b1-latest');
  const app = await startApp('b1-latest', [], tweak);
  const archives = () => readdirSync(watch).filter((n) => /^latest\.nzb\.hinzugefuegt(\.\d+)?$/.test(n)).length;
  try {
    for (let i = 1; i <= 13; i++) {
      dropNzb(watch, 'latest.nzb'); // mtime zurückgesetzt → gleich übernommen
      await waitFor(`Archiv ${i}`, async () => archives() === i && !existsSync(join(watch, 'latest.nzb')), 20_000, app);
    }
    assert.equal((await api(app, 'GET', '/api/state')).queue.length, 13);
    assert.equal(archives(), 13);
    assert.ok(existsSync(join(watch, 'latest.nzb.hinzugefuegt.12')));
    assert.deepEqual(await watchLog(app), []);
  } finally { await stopApp(app); }
});

test('0.6.3 B1: vorhandene Markierung – aus watch-imported.json archiviert, sonst eine Warnung', { skip }, async () => {
  const { watch, tweak } = watchSetup('b1-marker');
  // b) schon übernommen (watch-imported.json): Markierung archivieren, Eintrag entfernen, neue Datei übernehmen
  const old = join(watch, 'alt.nzb.wird-hinzugefuegt');
  writeFileSync(old, WATCH_NZB);
  const data = join(home, 'b1-marker', 'data');
  mkdirSync(data, { recursive: true });
  writeFileSync(join(data, 'watch-imported.json'), JSON.stringify([markId(old)]));
  const app = await startApp('b1-marker', [], tweak);
  try {
    await sleep(1500);
    assert.equal((await api(app, 'GET', '/api/state')).queue.length, 0, 'Start übernimmt die Markierung nicht');
    dropNzb(watch, 'alt.nzb');
    await waitFor('beide archiviert', async () => existsSync(join(watch, 'alt.nzb.hinzugefuegt.1')), 20_000, app);
    assert.ok(existsSync(join(watch, 'alt.nzb.hinzugefuegt')));
    assert.ok(!existsSync(old));
    assert.equal((await api(app, 'GET', '/api/state')).queue.length, 1);
    assert.deepEqual(JSON.parse(readFileSync(join(app.data, 'watch-imported.json'), 'utf8')), []);
    // c) fremde Markierung: einmal warnen, neue Datei überspringen
    writeFileSync(join(watch, 'neu.nzb.wird-hinzugefuegt'), WATCH_NZB);
    dropNzb(watch, 'neu.nzb');
    await waitFor('Warnung', async () => (await watchLog(app)).length > 0, 15_000, app);
    await sleep(11_000);
    assert.deepEqual(await watchLog(app), ['warn Überwachter Ordner: neu.nzb: frühere Übernahme liegt noch als neu.nzb.wird-hinzugefuegt – neue Datei wird übersprungen']);
    assert.ok(existsSync(join(watch, 'neu.nzb')));
    assert.equal((await api(app, 'GET', '/api/state')).queue.length, 1);
  } finally { await stopApp(app); }
});

test('0.6.3 B1: lange Mehrbyte-Namen (250 Byte) → Archiv endet auf .nzb.hinzugefuegt, höchstens 255 Byte', { skip }, async () => {
  const { watch, tweak } = watchSetup('b1-long');
  const a = '€'.repeat(82) + '.nzb';
  const b = '€'.repeat(81) + 'äx.nzb'; // gleicher Anfang
  assert.equal(Buffer.byteLength(a), 250);
  assert.equal(Buffer.byteLength(b), 250);
  dropNzb(watch, a);
  dropNzb(watch, b);
  const app = await startApp('b1-long', [], tweak);
  try {
    await waitFor('beide archiviert', async () => readdirSync(watch).filter((n) => n.includes('.hinzugefuegt')).length === 2, 20_000, app);
    // der leere Importordner verschwindet erst direkt nach dem letzten Archivieren
    await waitFor('leerer Importordner entfernt', async () => !existsSync(join(watch, '.neobinz-import')), 10_000, app);
    const names = readdirSync(watch).sort();
    assert.equal(names.length, 2, names.join('\n'));
    for (const n of names) {
      assert.ok(Buffer.byteLength(n) <= 255, `${Buffer.byteLength(n)} Byte`);
      assert.match(n, /\.nzb\.hinzugefuegt(\.\d+)?$/);
    }
    assert.ok(names.some((n) => n.endsWith('.nzb.hinzugefuegt')));
    assert.notEqual(names[0], names[1]);
    assert.ok(!existsSync(join(watch, '.neobinz-import')), 'leerer Importordner entfernt');
    assert.equal((await api(app, 'GET', '/api/state')).queue.length, 2);
  } finally { await stopApp(app); }
});

test('0.6.3 B4: .neobinz-import ist eine Datei → genau eine Warnung je NZB in 20 s', { skip }, async () => {
  const { watch, tweak } = watchSetup('b4-file');
  writeFileSync(join(watch, '.neobinz-import'), 'x');
  const n1 = 'ä'.repeat(120) + '.nzb';
  const n2 = 'ö'.repeat(120) + '.nzb';
  dropNzb(watch, n1);
  dropNzb(watch, n2);
  const app = await startApp('b4-file', [], tweak);
  try {
    await sleep(21_000);
    const w = (await logLines(app)).filter((l) => !l.startsWith('info'));
    assert.equal(w.length, 2, w.join('\n'));
    for (const n of [n1, n2]) {
      assert.equal(w.filter((l) => l.startsWith(`warn Überwachter Ordner: ${n}: kann nicht umbenannt werden (`) && l.endsWith(') – NZB wird nicht übernommen')).length, 1, w.join('\n'));
    }
    assert.equal((await api(app, 'GET', '/api/state')).queue.length, 0);
    assert.equal(readFileSync(join(watch, '.neobinz-import'), 'utf8'), 'x', 'Datei bleibt unangetastet');
  } finally { await stopApp(app); }
});

test('0.6.3 B10: mehrere NZBs in einem Durchgang → genau eine Platzprüfung, alle Aufträge starten', { skip }, async () => {
  const rel = makeTestRelease([{ name: 'p.bin', data: randomBytes(60_000) }], { segmentSize: 30_000 });
  const srv = await startMockNntp({ articles: rel.articles, username: 'u', password: 'p' });
  mocks.push(srv);
  const { watch, tweak } = watchSetup('b10-space');
  for (const n of ['a.nzb', 'b.nzb', 'c.nzb']) dropNzb(watch, n, rel.nzbXml);
  const app = await startApp('b10-space', [{ port: srv.port, priority: 0 }], (c) => { tweak(c); c.post.par2 = false; c.post.extract = false; });
  try {
    await waitFor('archiviert', async () => readdirSync(watch).filter((n) => n.endsWith('.nzb.hinzugefuegt')).length === 3, 20_000, app);
    const checks = (await logLines(app)).filter((l) => l.startsWith('info Testmodus: gebündelte Platzprüfung'));
    assert.deepEqual(checks, ['info Testmodus: gebündelte Platzprüfung für 3 Aufträge aus dem überwachten Ordner']);
    // spaceChecked: ein Auftrag startet erst nach der Platzprüfung → alle drei werden fertig
    await waitHistory(app, 3);
    await sleep(6000);
    assert.equal((await logLines(app)).filter((l) => l.startsWith('info Testmodus: gebündelte Platzprüfung')).length, 1, 'Durchgänge ohne neue Aufträge prüfen nicht');
  } finally { await stopApp(app); }
});

test('0.6.3 B6/B10: Speicherfehler während der Übernahme → erst nach erfolgreichem Speichern archiviert, Backoff gilt', { skip: skip || (noChmod && 'chmod wirkt hier nicht (root bzw. Windows)') }, async () => {
  const { watch, tweak } = watchSetup('b6-save');
  const app = await startApp('b6-save', [], tweak);
  const marker = join(watch, 'test.nzb.wird-hinzugefuegt');
  try {
    chmodSync(app.data, 0o555);
    try {
      dropNzb(watch, 'test.nzb');
      await waitFor('Markierung', async () => existsSync(marker), 20_000, app);
      await waitFor('Speicherfehler', async () => (await logLines(app)).some((l) => l.startsWith('error Speichern fehlgeschlagen: ')), 15_000, app);
      await sleep(20_000);
      assert.ok(existsSync(marker), 'bleibt markiert, solange nicht gespeichert');
      assert.ok(!existsSync(join(watch, 'test.nzb.hinzugefuegt')));
    } finally { chmodSync(app.data, 0o755); }
    await waitFor('Archiviert', async () => existsSync(join(watch, 'test.nzb.hinzugefuegt')), 90_000, app);
    assert.equal(readQueue(app).jobs.length, 1, 'Auftrag gespeichert, bevor archiviert wurde');
    const log = await logLines(app);
    const m = log.map((l) => /^info Speichern wieder möglich \(nach (\d+) Fehlversuchen\)$/.exec(l)).find(Boolean);
    assert.ok(m, log.join('\n'));
    // Backoff 3 s, 6 s, 12 s … – der überwachte Ordner (alle 5 s) speichert nicht zusätzlich
    assert.ok(Number(m![1]) <= 4, `Fehlversuche: ${m![1]}`);
    assert.equal((await api(app, 'GET', '/api/state')).queue.length, 1);
  } finally { await stopApp(app); }
});

test('0.6.3 B3: Markierung ändert sich vor dem Archivieren → Warnung, watch-imported.json, kein zweiter Auftrag', { skip: skip || (noChmod && 'chmod wirkt hier nicht (root bzw. Windows)') }, async () => {
  const { watch, tweak } = watchSetup('b3-changed');
  const app = await startApp('b3-changed', [], tweak);
  const marker = join(watch, 'test.nzb.wird-hinzugefuegt');
  let app2: App | null = null;
  try {
    chmodSync(app.data, 0o555);
    try {
      dropNzb(watch, 'test.nzb');
      await waitFor('Markierung', async () => existsSync(marker), 20_000, app);
      await waitFor('Speicherfehler', async () => (await logLines(app)).some((l) => l.startsWith('error Speichern fehlgeschlagen: ')), 15_000, app);
      const t = new Date(Date.now() - 60_000);
      utimesSync(marker, t, t); // z. B. ein Sync-Programm
    } finally { chmodSync(app.data, 0o755); }
    const text = 'warn Überwachter Ordner: test.nzb: wurde während der Übernahme verändert – bleibt als test.nzb.wird-hinzugefuegt liegen';
    await waitFor('Warnung', async () => (await logLines(app)).includes(text), 90_000, app);
    await sleep(6000);
    assert.equal((await logLines(app)).filter((l) => l === text).length, 1);
    assert.ok(existsSync(marker));
    assert.ok(!existsSync(join(watch, 'test.nzb.hinzugefuegt')));
    assert.deepEqual(JSON.parse(readFileSync(join(app.data, 'watch-imported.json'), 'utf8')), [markId(marker)]);
    assert.equal((await api(app, 'GET', '/api/state')).queue.length, 1);
    await stopApp(app);
    app2 = { ...app, proc: launch(app) };
    await waitPing(app2.base);
    await sleep(7000);
    assert.equal((await api(app2, 'GET', '/api/state')).queue.length, 1, 'kein zweiter Auftrag nach dem Neustart');
    assert.equal(savedNzbs(app2), 1);
  } finally { await stopApp(app2 ?? app); }
});

test('0.6.3 B8: Ablage als .fehler scheitert → eine Warnung', { skip: skip || (noChmod && 'chmod wirkt hier nicht (root bzw. Windows)') }, async () => {
  const { watch, tweak } = watchSetup('b8-fehler');
  writeFileSync(join(watch, 'kaputt.nzb.wird-hinzugefuegt'), 'keine NZB');
  chmodSync(watch, 0o555);
  try {
    const app = await startApp('b8-fehler', [], tweak);
    try {
      const pre = 'warn Überwachter Ordner: kaputt.nzb: konnte nicht als .fehler abgelegt werden (';
      await waitFor('Warnung', async () => (await logLines(app)).some((l) => l.startsWith(pre)), 15_000, app);
      await sleep(6000);
      const w = (await logLines(app)).filter((l) => l.startsWith(pre));
      assert.equal(w.length, 1);
      assert.match(w[0], /\)$/);
      assert.ok((await logLines(app)).some((l) => l.startsWith('error Überwachter Ordner: kaputt.nzb: ')));
    } finally { await stopApp(app); }
  } finally { chmodSync(watch, 0o755); }
});

// ====================================================================== 0.6.3 Nachtrag C
test('0.6.3 C1: Quittung mit Auftrag, Markierung beim Start verändert → kein Import, Warnung, watch-imported.json', { skip }, async () => {
  const { app, watch, jobId, marker } = await crashAfterSave('c1-changed');
  const t = new Date(Date.now() - 3000);
  utimesSync(marker, t, t);
  const app2 = { ...app, proc: launch(app) };
  try {
    await waitPing(app2.base);
    const text = 'warn Überwachter Ordner: test.nzb: wurde während der Übernahme verändert – bleibt als test.nzb.wird-hinzugefuegt liegen';
    await waitFor('Warnung', async () => (await logLines(app2)).includes(text), 15_000, app2);
    await sleep(6000);
    assert.deepEqual((await api(app2, 'GET', '/api/state')).queue.map((j: any) => j.id), [jobId], 'genau ein Auftrag');
    assert.equal(savedNzbs(app2), 1);
    assert.deepEqual(await watchLog(app2), [text]);
    assert.deepEqual(readdirSync(watch), ['test.nzb.wird-hinzugefuegt'], 'nicht archiviert');
    assert.deepEqual(JSON.parse(readFileSync(join(app2.data, 'watch-imported.json'), 'utf8')), [markId(marker)]);
  } finally { await stopApp(app2); }
});

for (const variant of ['Verlauf', 'jobDone'] as const) {
  test(`0.6.3 C2: Quittung, Auftrag nicht mehr in der Warteschlange (${variant}) → nur archiviert, kein neuer Auftrag`, { skip }, async () => {
    const { app, watch, jobId } = await crashAfterSave(`c2-${variant}`);
    const q = readQueue(app);
    const job = q.jobs[0];
    q.jobs = [];
    if (variant === 'jobDone') q.watchPending[0].jobDone = true;
    writeFileSync(join(app.data, 'queue.json'), JSON.stringify(q));
    rmSync(join(app.data, 'queue.json.bak'), { force: true });
    rmSync(join(app.data, 'nzb', `${jobId}.nzb`), { force: true });
    if (variant === 'Verlauf') {
      writeFileSync(join(app.data, 'history.json'), JSON.stringify([{ id: jobId, name: job.name, status: 'done', sizeBytes: 1, completedAt: Date.now(), durationSec: 1, path: '', message: 'ok', log: [] }]));
    }
    const app2 = { ...app, proc: launch(app) };
    try {
      await waitPing(app2.base);
      await waitFor('Archiviert', async () => existsSync(join(watch, 'test.nzb.hinzugefuegt')), 15_000, app2);
      await sleep(6000);
      assert.equal((await api(app2, 'GET', '/api/state')).queue.length, 0, 'kein neuer Auftrag');
      assert.deepEqual(readdirSync(watch), ['test.nzb.hinzugefuegt']);
      assert.ok(!(await logLines(app2)).some((l) => l.includes('Auftrag fehlte nach Neustart')));
      assert.deepEqual(await watchLog(app2), []);
    } finally { await stopApp(app2); }
  });
}

test('0.6.3 C4: tmp-Reste *.neobinz-tmp im überwachten Ordner werden beim Start gelöscht (nur Dateien)', { skip }, async () => {
  const { watch, tweak } = watchSetup('c4-tmp');
  writeFileSync(join(watch, 'x.nzb.hinzugefuegt.neobinz-tmp'), 'halb');
  writeFileSync(join(watch, '.0123456789ab.neobinz-tmp'), 'halb');
  writeFileSync(join(watch, 'notiz.txt'), 'bleibt');
  mkdirSync(join(watch, 'ordner.neobinz-tmp'));
  mkdirSync(join(watch, 'sub'));
  writeFileSync(join(watch, 'sub', 'tief.neobinz-tmp'), 'bleibt');
  const app = await startApp('c4-tmp', [], tweak);
  try {
    await sleep(500);
    assert.deepEqual(readdirSync(watch).sort(), ['notiz.txt', 'ordner.neobinz-tmp', 'sub']);
    assert.ok(existsSync(join(watch, 'sub', 'tief.neobinz-tmp')), 'nicht rekursiv');
  } finally { await stopApp(app); }
});

test('0.6.3 C1: Quittung überlebt den Start, neue gleichnamige NZB → übernommen (2 Aufträge, .hinzugefuegt.1); Feldreihenfolge in queue.json', { skip: skip || (noChmod && 'chmod wirkt hier nicht (root bzw. Windows)') }, async () => {
  const { watch, tweak } = watchSetup('c1-new');
  dropNzb(watch, 'test.nzb');
  const app = await startApp('c1-new', [], tweak);
  const archive = join(watch, 'test.nzb.hinzugefuegt');
  await waitFor('Archiviert', async () => existsSync(archive), 20_000, app);
  await stopApp(app);
  const q = readQueue(app);
  const jobId = q.jobs[0].id;
  const marker = join(watch, 'test.nzb.wird-hinzugefuegt');
  // Quittung mit bekanntem Auftrag, Markierung fehlt (z. B. schon archiviert, Quittung noch nicht entfernt)
  const { size, mtime } = markId(archive);
  q.watchPending = [{ path: marker, size, mtime, jobId }];
  writeFileSync(join(app.data, 'queue.json'), JSON.stringify(q));
  // überwachter Ordner beim Start nicht lesbar → die Quittung übersteht den Start
  chmodSync(watch, 0o000);
  const app2 = { ...app, proc: launch(app) };
  try {
    try {
      await waitPing(app2.base);
      await api(app2, 'POST', '/api/pause'); // Speichern auslösen, solange die Quittung noch besteht
      await waitFor('gespeichert', async () => readQueue(app2).paused === true, 10_000, app2);
      const text = readFileSync(join(app2.data, 'queue.json'), 'utf8');
      const m = /"watchPending": \[\s*\{([^}]*)\}/.exec(text);
      assert.ok(m, text);
      assert.deepEqual([...m![1].matchAll(/"(\w+)":/g)].map((x) => x[1]), ['path', 'size', 'mtime', 'jobId'], 'Feldreihenfolge');
    } finally { chmodSync(watch, 0o755); }
    // neue gleichnamige NZB mit anderem Inhalt
    const other = makeTestRelease([{ name: 'n.bin', data: randomBytes(3000) }], { segmentSize: 100_000 }).nzbXml;
    dropNzb(watch, 'test.nzb', other);
    await waitFor('neue NZB archiviert', async () => existsSync(archive + '.1'), 20_000, app2);
    await sleep(6000);
    const st = await api(app2, 'GET', '/api/state');
    assert.equal(st.queue.length, 2, 'neue NZB übernommen');
    assert.ok(st.queue.some((j: any) => j.id === jobId));
    assert.deepEqual(await watchLog(app2), [], 'keine Warnung');
    assert.deepEqual(readdirSync(watch).sort(), ['test.nzb.hinzugefuegt', 'test.nzb.hinzugefuegt.1']);
    const wi = join(app2.data, 'watch-imported.json');
    if (existsSync(wi)) assert.deepEqual(JSON.parse(readFileSync(wi, 'utf8')), []);
    await waitFor('Quittungen entfernt', async () => readQueue(app2).watchPending?.length === 0, 10_000, app2);
  } finally { await stopApp(app2); }
});

test('0.7.2: blockierte Archivierung und blockierte Ersatzquittung → ein Auftrag nach Neustart', { skip: skip || (noChmod && 'chmod wirkt hier nicht') }, async () => {
  const sub = 'blocked-receipt';
  const { watch, tweak } = watchSetup(sub);
  const data = join(home, sub, 'data');
  mkdirSync(data, { recursive: true });
  const index = join(data, 'watch-imported.json');
  writeFileSync(index, '[]');
  mkdirSync(index + '.bak');
  writeFileSync(join(watch, 'test.nzb.wird-hinzugefuegt'), WATCH_NZB);
  chmodSync(watch, 0o555);
  try {
    const app = await startApp(sub, [], tweak);
    try {
      await waitFor('Warnung', async () => (await logLines(app)).some(l => l.includes('watch-imported.json nicht gespeichert')), 10_000, app);
    } finally { await stopApp(app); }
    assert.equal(readQueue(app).watchPending.length, 1);
  } finally { chmodSync(watch, 0o755); }
  rmSync(index + '.bak', { recursive: true });
  const again = await startApp(sub, [], tweak);
  try {
    await waitFor('Archiviert', async () => existsSync(join(watch, 'test.nzb.hinzugefuegt')), 10_000, again);
    assert.equal((await api(again, 'GET', '/api/state')).queue.length, 1);
    assert.equal(savedNzbs(again), 1);
  } finally { await stopApp(again); }
});

// ---------------------------------------------------------------- 0.7.3: Restbefunde aus der Prüfung von 0.7.2

/** Winzige NZB je Nummer (kein Server nötig: die Aufträge bleiben in der Warteschlange). */
const tinyNzb = (i: number) => `<nzb><file poster="test" date="123" subject="&quot;part${i}.txt&quot; yEnc (1/1)"><groups><group>test</group></groups>`
  + `<segments><segment bytes="123" number="1">${i}@example.invalid</segment></segments></file></nzb>`;
const putMarkers = (watch: string, n: number) => { for (let i = 0; i < n; i++) writeFileSync(join(watch, `${i}.nzb.wird-hinzugefuegt`), tinyNzb(i)); };
const readIndex = (app: App): any[] | null => { try { return JSON.parse(readFileSync(join(app.data, 'watch-imported.json'), 'utf8')); } catch { return null; } };
const countNames = (watch: string, re: RegExp) => readdirSync(watch).filter((x) => re.test(x)).length;
/** Neu starten und warten, bis die Startwiederherstellung des überwachten Ordners durch ist (Zeile „gestartet“ kommt danach). */
async function restartApp(app: App): Promise<App> {
  const next = { ...app, proc: launch(app) };
  await waitPing(next.base);
  await waitFor('gestartet', async () => (await logLines(next)).some((l) => l.includes(' gestartet – ')), 60_000, next);
  return next;
}
/** watch-imported.json lässt sich nicht speichern (die Sicherung `.bak` ist ein Ordner). */
function blockIndex(sub: string): () => void {
  const data = join(home, sub, 'data');
  mkdirSync(data, { recursive: true });
  const index = join(data, 'watch-imported.json');
  writeFileSync(index, '[]');
  mkdirSync(index + '.bak');
  return () => rmSync(index + '.bak', { recursive: true, force: true });
}

for (const n of [199, 200, 201, 500]) {
  test(`0.7.3 D6: ${n} Markierungen, Archivieren blockiert → über vier Starts bleibt es bei ${n} Aufträgen`, { skip: skip || (noChmod && 'chmod wirkt hier nicht (root bzw. Windows)') }, async () => {
    const sub = `count-${n}`;
    const { watch, tweak } = watchSetup(sub);
    putMarkers(watch, n);
    chmodSync(watch, 0o555);
    let app: App | null = null;
    try {
      // Start 1: alle übernommen, Ersatznachweise vollständig, Quittungen erledigt
      app = await startApp(sub, [], tweak);
      const first = app;
      await waitFor('Ersatznachweise', async () => readIndex(first)?.length === n && readQueue(first).watchPending?.length === 0, 60_000, first);
      await stopApp(app);
      assert.equal(readQueue(app).jobs.length, n);
      assert.equal(savedNzbs(app), n);
      // Start 2: Ordner weiter nur lesbar – nichts wird erneut übernommen, die Nachweise bleiben
      app = await restartApp(app);
      await stopApp(app);
      assert.equal(readQueue(app).jobs.length, n, 'Start 2');
      assert.equal(savedNzbs(app), n, 'Start 2: kein Doppelimport');
      assert.equal(readIndex(app)?.length, n);
      assert.equal(countNames(watch, /\.wird-hinzugefuegt$/), n);
      // Start 3: wieder schreibbar – das Archivieren wird nachgeholt, die Liste ist danach leer
      chmodSync(watch, 0o755);
      app = await restartApp(app);
      await stopApp(app);
      assert.equal(readQueue(app).jobs.length, n, 'Start 3');
      assert.equal(savedNzbs(app), n, 'Start 3: kein Doppelimport');
      assert.equal(countNames(watch, /\.nzb\.hinzugefuegt$/), n);
      assert.equal(countNames(watch, /\.wird-hinzugefuegt$/), 0);
      assert.deepEqual(readIndex(app), []);
      // Start 4: nichts mehr zu tun
      app = await restartApp(app);
      await stopApp(app);
      assert.equal(readQueue(app).jobs.length, n, 'Start 4');
      assert.equal(savedNzbs(app), n, 'Start 4: kein Doppelimport');
      assert.equal(readdirSync(watch).length, n);
    } finally {
      chmodSync(watch, 0o755);
      if (app) await stopApp(app);
    }
  });
}

test('0.7.3 D1/D2/D4: Markierung nicht abfragbar (Ordner 0444) → Quittungen bleiben, kein Doppelimport; Dauerfehler schreibt queue.json nicht neu', { skip: skip || (noChmod && 'chmod wirkt hier nicht (root bzw. Windows)') }, async () => {
  const sub = 'lstat-fehler';
  const n = 5;
  const { watch, tweak } = watchSetup(sub);
  putMarkers(watch, n);
  const unblock = blockIndex(sub);
  chmodSync(watch, 0o555);
  let app: App | null = null;
  try {
    // Archivieren und Ersatznachweis scheitern: die Quittungen bleiben in queue.json
    app = await startApp(sub, [], tweak);
    const first = app;
    const w = await waitFor('Warnung', async () => (await logLines(first)).find((l) => l.includes('watch-imported.json nicht gespeichert')), 20_000, first);
    // D4: Fehlerursache in der Meldung, fester Text
    assert.match(w, /^warn Überwachter Ordner: watch-imported\.json nicht gespeichert \(.+\) – Quittungen bleiben in queue\.json\.$/);
    await waitFor('Quittungen gespeichert', async () => existsSync(join(first.data, 'queue.json')) && readQueue(first).watchPending?.length === n, 10_000, first);
    // D2: im Dauerfehler wird queue.json nicht bei jedem Durchgang (alle 5 s) neu geschrieben
    const q = join(app.data, 'queue.json');
    const before = statSync(q, { bigint: true });
    await sleep(12_000);
    const after = statSync(q, { bigint: true });
    assert.equal(after.ino, before.ino, 'queue.json nicht ersetzt');
    assert.equal(after.mtimeNs, before.mtimeNs, 'queue.json nicht neu geschrieben');
    const log = await logLines(app);
    assert.equal(log.filter((l) => l.includes('watch-imported.json nicht gespeichert')).length, 1, 'eine Warnung zur Indexdatei');
    assert.equal(log.filter((l) => l.includes('übernommen, aber nicht umbenannt')).length, n, 'eine Warnung je Datei');
    await stopApp(app);
    assert.equal(readQueue(app).watchPending.length, n);
    // Ordner lesbar, aber nicht betretbar: die Markierungen sind nicht abfragbar – das ist nicht „weg“
    unblock();
    chmodSync(watch, 0o444);
    app = await restartApp(app);
    await sleep(6_000); // ein weiterer Durchgang
    await stopApp(app);
    chmodSync(watch, 0o755);
    const q2 = readQueue(app);
    assert.equal(q2.jobs.length, n);
    assert.equal(q2.watchPending.length, n, 'Quittungen bleiben erhalten');
    assert.ok(q2.watchPending.every((r: any) => typeof r.jobId === 'string'));
    assert.deepEqual(readIndex(app), []);
    assert.equal(savedNzbs(app), n);
    // normaler Ordner: nur archivieren, kein Doppelimport
    app = await restartApp(app);
    const third = app;
    await waitFor('Quittungen erledigt', async () => readQueue(third).watchPending?.length === 0, 15_000, third);
    await stopApp(app);
    assert.equal(readQueue(app).jobs.length, n);
    assert.equal(savedNzbs(app), n, 'kein Doppelimport');
    assert.equal(countNames(watch, /\.nzb\.hinzugefuegt$/), n);
    assert.equal(countNames(watch, /\.wird-hinzugefuegt$/), 0);
  } finally {
    chmodSync(watch, 0o755);
    unblock();
    if (app) await stopApp(app);
  }
});

test('0.7.3 D3: watch-imported.json beim Start – fehlende Markierung entfernt, unveränderte archiviert, veränderte bleibt mit Eintrag', { skip: skip || (noChmod && 'chmod wirkt hier nicht (root bzw. Windows)') }, async () => {
  const sub = 'index-tidy';
  const { watch, tweak } = watchSetup(sub);
  putMarkers(watch, 3);
  const marker = (i: number) => join(watch, `${i}.nzb.wird-hinzugefuegt`);
  chmodSync(watch, 0o555);
  let app: App | null = null;
  try {
    app = await startApp(sub, [], tweak);
    const first = app;
    await waitFor('Ersatznachweise', async () => readIndex(first)?.length === 3 && readQueue(first).watchPending?.length === 0, 20_000, first);
    await stopApp(app);
    chmodSync(watch, 0o755);
    const list = readIndex(app)!;
    const entry = (i: number) => list.find((x) => x.path === marker(i));
    // 0: vom Nutzer gelöscht, 1: verändert (z. B. Sync-Programm), 2: unverändert
    rmSync(marker(0));
    const t = new Date(Date.now() - 60_000);
    utimesSync(marker(1), t, t);
    for (let run = 2; run <= 3; run++) {
      app = await restartApp(app);
      await sleep(run === 2 ? 6_000 : 0); // einmal auch einen normalen Durchgang abwarten
      const log = await logLines(app);
      await stopApp(app);
      assert.deepEqual(readIndex(app), [entry(1)], `Start ${run}: nur der Eintrag der veränderten Markierung bleibt, unverändert`);
      assert.deepEqual(readdirSync(watch).sort(), ['1.nzb.wird-hinzugefuegt', '2.nzb.hinzugefuegt'], `Start ${run}`);
      assert.equal(readQueue(app).jobs.length, 3, `Start ${run}: nichts erneut übernommen`);
      assert.equal(savedNzbs(app), 3, `Start ${run}: kein Doppelimport`);
      assert.deepEqual(log.filter((l) => !l.startsWith('info ')), ['warn Überwachter Ordner: 1.nzb: frühere Übernahme liegt verändert als 1.nzb.wird-hinzugefuegt – wird nicht erneut übernommen'], `Start ${run}: genau eine Warnung`);
    }
    // auch die letzte Markierung ist weg: die Liste wird leer geschrieben
    rmSync(marker(1));
    app = await restartApp(app);
    await stopApp(app);
    assert.deepEqual(readIndex(app), []);
    assert.equal(savedNzbs(app), 3);
  } finally {
    chmodSync(watch, 0o755);
    if (app) await stopApp(app);
  }
});

/** Laufwerk ausgehängt: der Einhängepunkt ist da, aber leer. Ergebnis: wieder einhängen. */
function unmountDir(watch: string): () => void {
  const mode = statSync(watch).mode & 0o777;
  chmodSync(watch, 0o755);
  renameSync(watch, watch + '.weg');
  mkdirSync(watch);
  chmodSync(watch + '.weg', mode);
  return () => { chmodSync(watch + '.weg', 0o755); rmSync(watch, { recursive: true }); renameSync(watch + '.weg', watch); };
}

for (const kind of ['Nachweise', 'Quittungen beim Start', 'Quittungen im Betrieb'] as const) {
  test(`0.7.3 E1: überwachter Ordner zeitweise leer (${kind}) → kein Doppelimport`, { skip: skip || (noChmod && 'chmod wirkt hier nicht (root bzw. Windows)') }, async () => {
    const sub = `leer-${kind.replaceAll(' ', '-')}`;
    const { watch, tweak } = watchSetup(sub);
    putMarkers(watch, 2);
    const receipts = kind !== 'Nachweise';
    const unblock = receipts ? blockIndex(sub) : () => {};
    chmodSync(watch, 0o555);
    let app: App | null = null;
    let mount: (() => void) | null = null;
    try {
      app = await startApp(sub, [], tweak);
      const first = app;
      if (receipts) await waitFor('Quittungen gespeichert', async () => existsSync(join(first.data, 'queue.json')) && readQueue(first).watchPending?.length === 2, 20_000, first);
      else await waitFor('Ersatznachweise', async () => readIndex(first)?.length === 2 && readQueue(first).watchPending?.length === 0, 20_000, first);
      if (kind === 'Quittungen im Betrieb') {
        mount = unmountDir(watch);
        await sleep(16_000); // fälliger Archivier-Durchgang (5 s, dann 10 s)
        await stopApp(app);
      } else {
        await stopApp(app);
        mount = unmountDir(watch);
        app = await restartApp(app);
        await sleep(6_000); // ein weiterer Durchgang
        await stopApp(app);
      }
      if (receipts) assert.equal(readQueue(app).watchPending.length, 2, 'Quittungen bleiben');
      else assert.equal(readIndex(app)?.length, 2, 'Nachweise bleiben');
      mount();
      mount = null;
      unblock();
      app = await restartApp(app);
      await stopApp(app);
      assert.equal(readQueue(app).jobs.length, 2);
      assert.equal(savedNzbs(app), 2, 'kein Doppelimport');
      assert.equal(countNames(watch, /\.nzb\.hinzugefuegt$/), 2);
      assert.equal(countNames(watch, /\.wird-hinzugefuegt$/), 0);
    } finally {
      mount?.();
      chmodSync(watch, 0o755);
      unblock();
      if (app) await stopApp(app);
    }
  });
}

test('0.7.3 E2: veralteter Nachweis und veraltete Quittung → neue x.nzb wird übernommen, beide sind danach weg', { skip }, async () => {
  const sub = 'veraltet';
  const { watch, tweak } = watchSetup(sub);
  writeFileSync(join(watch, 'andere.txt'), 'x');
  let app = await startApp(sub, [], tweak);
  try {
    const index = join(app.data, 'watch-imported.json');
    const entry = (n: string) => ({ path: join(watch, `${n}.wird-hinzugefuegt`), size: 1, mtime: 2 });
    // im laufenden Betrieb: Nachweis ohne Markierung, dann eine neue Datei mit diesem Namen
    writeFileSync(index, JSON.stringify([entry('a.nzb'), entry('b.nzb')]));
    dropNzb(watch, 'a.nzb', tinyNzb(1));
    const first = app;
    await waitFor('Übernahme', async () => existsSync(join(watch, 'a.nzb.hinzugefuegt')), 20_000, first);
    assert.deepEqual(readIndex(app), [entry('b.nzb')], 'nur der Nachweis der neuen Datei ist weg');
    await stopApp(app);
    assert.equal(savedNzbs(app), 1);
    // verlorenes Umbenennen (Stromausfall): Quittung für genau diese Datei bleibt gültig, kein Doppelimport
    renameSync(join(watch, 'a.nzb.hinzugefuegt'), join(watch, 'a.nzb'));
    const st = statSync(join(watch, 'a.nzb'), { bigint: true });
    const q = readQueue(app);
    q.watchPending = [{ path: join(watch, 'a.nzb.wird-hinzugefuegt'), size: Number(st.size), mtime: Number(st.mtimeNs / 1_000_000n), jobId: q.jobs[0].id }];
    writeFileSync(join(app.data, 'queue.json'), JSON.stringify(q));
    app = await restartApp(app);
    const second = app;
    await waitFor('archiviert', async () => existsSync(join(watch, 'a.nzb.hinzugefuegt')), 20_000, second);
    await stopApp(app);
    assert.equal(savedNzbs(app), 1, 'kein Doppelimport');
    assert.equal(readQueue(app).watchPending.length, 0);
  } finally { await stopApp(app); }
});

// ====================================================================== Aus der früheren Node-Ausgabe übernommen

const LINUX = 'Linux.Mint.22.x64-GRP';
const IX_KEY = 'rest-geheim-1234567890';
const IX_NZKEY = 'nz-geheim-0987654321';

async function indexerApp(sub: string): Promise<{ app: App; ix: Awaited<ReturnType<typeof startMockIndexer>> }> {
  const rel = makeTestRelease([{ name: 'datei.bin', data: randomBytes(20_000) }]);
  const ix = await startMockIndexer(rel.nzbXml, IX_KEY, IX_NZKEY);
  mocks.push(ix);
  const app = await startApp(sub, [], (c) => {
    c.indexers = [
      { id: 'rest', name: 'Mein Indexer', type: 'treasuremaps', url: ix.rest.url, apiKey: IX_KEY, enabled: true },
      { id: 'nz', name: 'NZ', type: 'newznab', url: ix.newznab.url, apiKey: IX_NZKEY, enabled: true },
    ];
  });
  return { app, ix };
}
const post = (app: App, path: string, body: unknown) => fetch(app.base + path, { method: 'POST', headers: { 'X-NeoBinz': '1', 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

test('Indexer: Suche und „Laden“ über die HTTP-API – Links und Schlüssel bleiben im Dienst', { skip }, async () => {
  const { app, ix } = await indexerApp('ix-http');
  try {
    const r = await api(app, 'GET', '/api/search?q=Linux%20ISO');
    assert.deepEqual(r.errors, []);
    assert.deepEqual(r.items.map((x: any) => x.guid).sort(), ['g1', 'g2', 'nz1']);
    assert.ok(r.items.every((x: any) => x.downloadUrl === null), 'keine Download-Links an die Oberfläche');
    assert.ok(!JSON.stringify(r).includes('geheim'), 'keine Schlüssel in der Antwort');
    const s = ix.rest.seen.at(-1)!;
    assert.equal(s.key, IX_KEY, 'Schlüssel im Header');
    assert.ok(!s.url.includes(IX_KEY), 'nicht in der Adresse');

    // REST: Weiterleitung auf eine andere Herkunft, der Schlüssel geht nicht mit
    assert.equal((await post(app, '/api/search/grab', { indexerId: 'rest', guid: 'g1', title: LINUX, paused: true })).status, 200);
    assert.deepEqual(ix.cdn.seen, [{ url: '/nzb/g1.nzb?token=einmalig', key: undefined }]);
    // Newznab: Link mit Schlüssel kommt aus dem Dienst, ein mitgeschickter wird ignoriert
    assert.equal((await post(app, '/api/search/grab', { indexerId: 'nz', guid: 'nz1', title: 'Newznab.Release-GRP', paused: true, link: `${ix.cdn.url}/fremd` })).status, 200);
    assert.equal(ix.newznab.seen.at(-1)!.url, `/dl/nz1?apikey=${IX_NZKEY}`);
    assert.equal(ix.cdn.seen.length, 1, 'fremder Link nicht abgerufen');
    const q = (await api(app, 'GET', '/api/state')).queue;
    assert.deepEqual(q.map((j: any) => [j.name, j.status]), [[LINUX, 'paused'], ['Newznab.Release-GRP', 'paused']]);

    assert.equal((await post(app, '/api/search/grab', { indexerId: 'rest', guid: 'g2', title: 'x' })).status, 502, 'NZB fehlt beim Indexer');
    assert.equal((await fetch(`${app.base}/api/search?q=`, { headers: { 'X-NeoBinz': '1' } })).status, 400);
    assert.equal((await fetch(`${app.base}/api/search?q=x`)).status, 403, 'ohne Kopfzeile X-NeoBinz');
    assert.ok(!(await logLines(app)).join('\n').includes('geheim'), 'keine Schlüssel im Protokoll');
  } finally { await stopApp(app); }
});

test('Indexer: Test mit maskiertem Schlüssel nutzt den gespeicherten, ein neuer ersetzt ihn', { skip }, async () => {
  const { app, ix } = await indexerApp('ix-key');
  const onDisk = () => JSON.parse(readFileSync(join(app.data, 'config.json'), 'utf8')).indexers[0].apiKey;
  try {
    const cfg = await api(app, 'GET', '/api/config');
    assert.ok(!JSON.stringify(cfg).includes('geheim'));
    assert.match(cfg.indexers[0].apiKey, /^\u2022+$/);
    const t = await api(app, 'POST', '/api/indexers/test', cfg.indexers[0]);
    assert.equal(t.ok, true, t.message);
    assert.match(t.message, /angemeldet als tester/);
    assert.ok(!JSON.stringify(await api(app, 'PUT', '/api/config', cfg)).includes('geheim'));
    assert.equal(onDisk(), IX_KEY, 'maskiert zurückgeschickt → Schlüssel bleibt');
    cfg.indexers[0].apiKey = 'neu-123';
    await api(app, 'PUT', '/api/config', cfg);
    assert.equal(onDisk(), 'neu-123');
    assert.equal((await api(app, 'POST', '/api/indexers/test', cfg.indexers[0])).ok, false, 'Indexer kennt den neuen Schlüssel noch nicht');
    ix.key = 'neu-123';
    assert.equal((await api(app, 'POST', '/api/indexers/test', cfg.indexers[0])).ok, true);
  } finally { await stopApp(app); }
});

/** `--mcp` gegen die laufende Instanz; jede Zeile auf stdout muss JSON sein. */
function mcpClient(app: App) {
  const p = spawn(BIN, ['--mcp', '--data', app.data, '--port', String(app.port)], { stdio: ['pipe', 'pipe', 'pipe'] });
  procs.push(p);
  const replies: any[] = [];
  createInterface({ input: p.stdout! }).on('line', (l) => replies.push(JSON.parse(l)));
  const reply = async (what: string, match: (m: any) => boolean) => {
    const t0 = Date.now();
    while (!replies.some(match)) { if (Date.now() - t0 > 15_000) throw new Error(`keine Antwort: ${what}`); await sleep(20); }
    return replies.find(match);
  };
  let id = 0;
  return {
    raw: (s: string) => p.stdin!.write(s + '\n'),
    reply,
    tool: async (name: string, args: unknown = {}): Promise<{ text: string; isError: boolean }> => {
      const n = ++id;
      p.stdin!.write(JSON.stringify({ jsonrpc: '2.0', id: n, method: 'tools/call', params: { name, arguments: args } }) + '\n');
      const r = await reply(name, (m) => m.id === n);
      return { text: r.result.content[0].text, isError: !!r.result.isError };
    },
    close: async () => { const e = new Promise((r) => p.once('exit', r)); p.stdin!.end(); await e; },
  };
}

test('MCP: Suche mit Nummern, Laden per Nummer, bekannte Titel markiert', { skip }, async () => {
  const { app } = await indexerApp('mcp-suche');
  const m = mcpClient(app);
  try {
    const early = await m.tool('download', { numbers: [1] });
    assert.equal(early.isError, true);
    assert.match(early.text, /erst „search“/);

    const s = await m.tool('search', { query: 'linux' });
    assert.equal(s.isError, false, s.text);
    assert.match(s.text, /^3 von \d+ Treffern/);
    assert.match(s.text, /Geschuetzt\.Release-GRP\n.*evtl\. Passwort/);
    assert.doesNotMatch(s.text, /schon in der Warteschlange|geheim/);
    const nr = Number(new RegExp(`^(\\d+)\\. ${LINUX.replaceAll('.', '\\.')}$`, 'm').exec(s.text)?.[1]);
    assert.ok(nr >= 1, s.text);

    const d = await m.tool('download', { numbers: [nr, 7], paused: true });
    const [job] = (await api(app, 'GET', '/api/state')).queue;
    assert.equal(job.name, LINUX);
    assert.equal(job.status, 'paused');
    assert.ok(d.text.includes(`Nr. ${nr}: „${LINUX}“`) && d.text.includes(job.id), d.text);
    assert.match(d.text, /Nr\. 7: gibt es in der letzten Suche nicht \(1–3\)/);
    assert.match((await m.tool('search', { query: 'linux' })).text, new RegExp(`${LINUX.replaceAll('.', '\\.')}\\n.*schon in der Warteschlange`));

    m.raw('kein json');
    const bad = await m.reply('Fehler zu ungültigem JSON', (x) => x.error?.code === -32700);
    assert.equal(bad.id, null);
  } finally { await m.close(); await stopApp(app); }
});

test('MCP: Status, Job per Namensteil, Limit, Verlauf und Protokoll', { skip }, async () => {
  const srv = await startMockNntp({ articles: new Map(), username: 'u', password: 'p' });
  mocks.push(srv);
  const app = await startApp('mcp-jobs', [{ port: srv.port, priority: 0 }]);
  const m = mcpClient(app);
  try {
    // ein fehlgeschlagener Job (Server hat keinen Artikel) für Verlauf und Protokoll
    await addNzb(app, WATCH_NZB, 'Fehlt.Alles.nzb');
    await waitHistory(app);
    await m.tool('pause');
    assert.equal((await api(app, 'GET', '/api/state')).paused, true);
    const a = await addNzb(app, WATCH_NZB, 'Mein.Film.2026.nzb');
    const b = (await api(app, 'POST', '/api/add?name=Anderes.Release.nzb&password=archiv-pw-1', undefined, Buffer.from(WATCH_NZB))).ids[0];
    const job = async (id: string) => (await api(app, 'GET', '/api/state')).queue.find((j: any) => j.id === id);
    assert.equal((await job(b)).password, 'archiv-pw-1');

    const st = await m.tool('status');
    assert.match(st.text, /PAUSIERT/);
    assert.ok(st.text.includes('Mein.Film.2026') && st.text.includes(a), st.text);
    assert.ok(!st.text.includes('archiv-pw-1'), 'Archiv-Passwort wird nicht ausgegeben');

    assert.equal((await m.tool('pause', { job: 'anderes' })).isError, false);
    assert.equal((await job(b)).status, 'paused');
    assert.notEqual((await job(a)).status, 'paused');
    const amb = await m.tool('pause', { job: 'e' });
    assert.equal(amb.isError, true);
    assert.match(amb.text, /mehrdeutig/);

    await m.tool('set_speed_limit', { mb_per_s: 2.5 });
    assert.equal((await api(app, 'GET', '/api/state')).speedLimitBps, 2_621_440);
    assert.equal((await m.tool('remove_job', { job: a, delete_files: true })).isError, false);
    assert.equal(await job(a), undefined);

    assert.match((await m.tool('history')).text, /Fehlt\.Alles[\s\S]*FEHLGESCHLAGEN/);
    const all = (await m.tool('log', { lines: 500 })).text.split('\n');
    const problems = (await m.tool('log', { lines: 500, problems_only: true })).text.split('\n');
    assert.ok(problems.length < all.length);
    assert.ok(problems.every((l) => / (WARN|ERROR) /.test(l)), problems.join('\n'));
  } finally { await m.close(); await stopApp(app); }
});

/** Dateien mit einem gemeinsamen par2-Satz `<set>.par2`. */
function withPar2(set: string, files: Array<{ name: string; data: Buffer }>): Array<{ name: string; data: Buffer }> {
  const src = mkdtempSync(join(home, 'src-'));
  for (const f of files) writeFileSync(join(src, f.name), f.data);
  const r = spawnSync(PAR2, ['c', '-q', '-q', '-r10', '-n1', '-s65536', `${set}.par2`, ...files.map((f) => f.name)], { cwd: src });
  assert.equal(r.status, 0, 'par2 create');
  return [...files, ...readdirSync(src).filter((n) => n.endsWith('.par2')).map((n) => ({ name: n, data: readFileSync(join(src, n)) }))];
}
const skipPar2 = skip || (!hasPar2 && 'par2 fehlt');

/** Startet mit Resten eines früheren Versuchs im Ordner `inc/<folder>` und wartet auf das Ergebnis. */
async function adoptRun(sub: string, name: string, folder: string, files: Array<{ name: string; data: Buffer }>, rest: Array<{ name: string; data: Buffer | string }>, tweak?: (c: any) => void) {
  const rel = makeTestRelease(files, { segmentSize: 50_000, obfuscate: true });
  const srv = await startMockNntp({ articles: rel.articles, username: 'u', password: 'p' });
  mocks.push(srv);
  const old = join(home, sub, 'inc', folder);
  mkdirSync(old, { recursive: true });
  for (const f of rest) writeFileSync(join(old, f.name), f.data);
  const app = await startApp(sub, [{ port: srv.port, priority: 0 }], tweak);
  await addNzb(app, rel.nzbXml, `${name}.nzb`);
  const [h] = await waitHistory(app);
  assert.equal(h.status, 'done', await detail(app, h));
  return { app, h, old, srv, articles: rel.articles.size };
}

test('Übernahme: vorhandene Datei per MD5 bestätigt, beschädigte neu geladen', { skip: skipPar2 }, async () => {
  const a = randomBytes(600_000), b = randomBytes(600_000);
  const files = withPar2('teil', [{ name: 'teil.part1.bin', data: a }, { name: 'teil.part2.bin', data: b }]);
  const broken = Buffer.from(b);
  broken[300_000] ^= 0xff;
  const { app, h, old, srv, articles } = await adoptRun('adopt', 'Uebernahme', 'Uebernahme.altesid', files,
    [{ name: 'teil.part1.bin', data: a }, { name: 'teil.part2.bin', data: broken }, files.find((f) => f.name === 'teil.par2')!]);
  try {
    assert.ok(readFileSync(join(h.path, 'teil.part1.bin')).equals(a));
    assert.ok(readFileSync(join(h.path, 'teil.part2.bin')).equals(b));
    const log = h.log.join('\n');
    assert.match(log, /teil\.part1\.bin: schon vorhanden/);
    assert.doesNotMatch(log, /teil\.part2\.bin: schon vorhanden/);
    assert.doesNotMatch(log, /zweite Prüfung übersprungen/, 'neu geladene Datei → par2 muss laufen');
    // teil.part1.bin hat 12 Artikel, davon wird nur der erste geladen
    assert.ok(srv.stats.bodyRequests <= articles - 11, `${srv.stats.bodyRequests} von ${articles} Artikeln geladen`);
    assert.ok(!existsSync(join(old, 'teil.part1.bin')), 'übernommene Datei verschoben');
    assert.ok(readFileSync(join(old, 'teil.part2.bin')).equals(broken), 'beschädigte Datei bleibt liegen');
  } finally { await stopApp(app); }
});

test('Übernahme: alles schon da → nur Kennungen geladen, par2 läuft nicht, alter Ordner <Name>.<12 Hex> weg', { skip: skipPar2 }, async () => {
  const a = randomBytes(400_000), b = randomBytes(400_000);
  const files = withPar2('voll', [{ name: 'voll.part1.bin', data: a }, { name: 'voll.part2.bin', data: b }]);
  const { app, h, old, srv, articles } = await adoptRun('adopt-all', 'Komplett', 'Komplett.0123456789ab', files, files.filter((f) => !f.name.includes('.vol')));
  try {
    assert.ok(readFileSync(join(h.path, 'voll.part1.bin')).equals(a));
    assert.ok(readFileSync(join(h.path, 'voll.part2.bin')).equals(b));
    assert.match(h.log.join('\n'), /zweite Prüfung übersprungen/);
    assert.ok(!h.log.some((l: string) => l.includes('[par2]')), h.log.join('\n'));
    assert.ok(srv.stats.bodyRequests <= articles - 14, `${srv.stats.bodyRequests} von ${articles} Artikeln geladen`);
    await sleep(400);
    assert.equal((await api(app, 'GET', '/api/state')).history.length, 1, 'nur einmal nachbearbeitet');
    assert.ok(!existsSync(old));
  } finally { await stopApp(app); }
});

for (const cleanupAll of [true, false]) {
  test(`Übernahme aus fremdem Ordner (alles aufräumen ${cleanupAll ? 'an' : 'aus'}): nur die übernommene Datei wandert`, { skip: skipPar2 }, async () => {
    const film = randomBytes(250_000);
    const files = withPar2('set', [{ name: 'film.mkv', data: film }]);
    const { app, h, old } = await adoptRun(`adopt-fremd-${cleanupAll}`, 'Film', 'Film', files,
      [...files.filter((f) => !f.name.includes('.vol')), { name: 'privat.txt', data: 'meins' }, { name: '0000.neobinz-part', data: 'rest' }],
      (c) => { c.post.cleanupAll = cleanupAll; c.post.deletePar2 = true; });
    try {
      assert.match(h.log.join('\n'), /film\.mkv: schon vorhanden/);
      assert.ok(readFileSync(join(h.path, 'film.mkv')).equals(film));
      assert.deepEqual(readdirSync(old).sort(), ['0000.neobinz-part', 'privat.txt', 'set.par2'], 'in fremden Ordnern wird nichts gelöscht');
    } finally { await stopApp(app); }
  });
}

test('Speicherplatz: zu wenig frei → Job wartet, läuft bei genug Platz weiter oder mit „Trotzdem laden“', { skip }, async () => {
  const dataA = randomBytes(400_000), dataB = randomBytes(300_000);
  const relA = makeTestRelease([{ name: 'a.bin', data: dataA }], { segmentSize: 50_000 });
  const relB = makeTestRelease([{ name: 'b.bin', data: dataB }], { segmentSize: 50_000 });
  const srv = await startMockNntp({ articles: new Map([...relA.articles, ...relB.articles]), username: 'u', password: 'p' });
  mocks.push(srv);
  const app = await startApp('platz', [{ port: srv.port, priority: 0 }]);
  const reserve = async (mb: number) => { const c = await api(app, 'GET', '/api/config'); c.minFreeSpaceMB = mb; await api(app, 'PUT', '/api/config', c); };
  const job = async (id: string) => (await api(app, 'GET', '/api/state')).queue.find((j: any) => j.id === id);
  try {
    await reserve(10_000_000); // rund 9,5 TB – mehr, als auf dem Testrechner frei ist
    const a = await addNzb(app, relA.nzbXml, 'Platz.A.nzb');
    const v = await waitFor('Job blockiert', async () => { const j = await job(a); return j?.spaceBlocked && j; }, 5000, app);
    assert.match(v.spaceNote, /Nicht genug Speicherplatz \(benötigt ca\. .+, frei .+ auf /);
    await sleep(1000);
    assert.equal(srv.stats.bodyRequests, 0, 'kein Artikel geladen, solange der Platz fehlt');

    await reserve(0);
    const [ha] = await waitHistory(app);
    assert.equal(ha.status, 'done', await detail(app, ha));
    assert.ok(readFileSync(join(ha.path, 'a.bin')).equals(dataA));

    await reserve(10_000_000);
    const b = await addNzb(app, relB.nzbXml, 'Platz.B.nzb');
    await waitFor('Job blockiert', async () => (await job(b))?.spaceBlocked, 5000, app);
    await api(app, 'POST', `/api/jobs/${b}/ignore-space`);
    await api(app, 'POST', '/api/resume'); // die laufende Prüfung kann die Warteschlange inzwischen angehalten haben
    const hb = (await waitHistory(app, 2)).find((x) => x.name === 'Platz.B');
    assert.equal(hb.status, 'done', await detail(app, hb));
    assert.ok(readFileSync(join(hb.path, 'b.bin')).equals(dataB));
  } finally { await stopApp(app); }
});

test('H3: CRC-Fehler ohne weiteren Server → Teil übernommen und gezählt, kein zweiter Versuch', { skip }, async () => {
  const rel = makeTestRelease([{ name: 'crc.bin', data: randomBytes(200_000) }], { segmentSize: 50_000 });
  const srv = await startMockNntp({ articles: rel.articles, username: 'u', password: 'p', corruptIds: new Set([[...rel.articles.keys()][0]]) });
  mocks.push(srv);
  const app = await startApp('crc-allein', [{ port: srv.port, priority: 0 }]);
  try {
    await addNzb(app, rel.nzbXml, 'Nur Ein Server.nzb');
    const [h] = await waitHistory(app);
    assert.equal(h.status, 'failed', h.message);
    assert.match(h.message, /unvollständig: 1 Artikel fehlen bzw\. fehlerhaft/);
    assert.equal(srv.stats.bodyRequests, rel.articles.size);
  } finally { await stopApp(app); }
});

test('H5: andere Serverliste nach dem Neustart → schon versuchte Artikel werden neu verteilt', { skip }, async () => {
  const data = randomBytes(300_000);
  const rel = makeTestRelease([{ name: 'ids.bin', data }], { segmentSize: 50_000 });
  const partial = new Map(rel.articles);
  partial.delete([...rel.articles.keys()][1]);
  const a = await startMockNntp({ articles: partial, username: 'u', password: 'p' });
  const c = await startMockNntp({ articles: rel.articles, username: 'u', password: 'p' });
  mocks.push(a, c);
  // ohne Testmodus: der tote Server B gilt lange als „kommt wieder“, der Artikel bleibt offen
  const app = await startApp('server-ids', [{ port: a.port, priority: 0 }, { port: await freePort(), priority: 1 }], (x) => { x.servers[0].id = 'srvA'; x.servers[1].id = 'srvB'; }, false);
  await addNzb(app, rel.nzbXml, 'Server Ids.nzb');
  await waitFor('ein Artikel offen', async () => (await api(app, 'GET', '/api/state')).queue[0]?.files[0].segmentsDone === rel.articles.size - 1, 20_000, app);
  await waitFor('A nach dem fehlenden Artikel gefragt', async () => a.stats.bodyRequests >= rel.articles.size, 10_000, app);
  await stopApp(app);
  assert.deepEqual(readQueue(app).serverIds, ['srvA', 'srvB']);

  // Neue Liste: C (hat alles) an Platz 0. Ohne Zurücksetzen hieße Bit 0 jetzt „C hat ihn nicht“.
  const file = join(app.data, 'config.json');
  const cfg = JSON.parse(readFileSync(file, 'utf8'));
  cfg.servers = [serverConfig({ id: 'srvC', name: 'C', port: c.port }), cfg.servers[0]];
  writeFileSync(file, JSON.stringify(cfg));
  const app2 = await restartApp(app);
  try {
    const [h] = await waitHistory(app2);
    assert.equal(h.status, 'done', await detail(app2, h));
    assert.ok(readFileSync(join(h.path, 'ids.bin')).equals(data));
  } finally { await stopApp(app2); }
});

test('A1: ungültige Message-ID → Artikel fehlt sofort, Verbindung bleibt, Server nicht gesperrt', { skip }, async () => {
  const rel = makeTestRelease([{ name: 'id.bin', data: randomBytes(200_000) }], { segmentSize: 50_000 });
  const srv = await startMockNntp({ articles: rel.articles, username: 'u', password: 'p' });
  mocks.push(srv);
  const app = await startApp('kaputte-id', [{ port: srv.port, priority: 0 }], (c) => { c.servers[0].connections = 1; });
  try {
    await addNzb(app, rel.nzbXml.replace(/(<segment [^>]*>)/, '$1bad '), 'Kaputte Id.nzb');
    const [h] = await waitHistory(app, 1, 20_000);
    assert.equal(h.status, 'failed', h.message);
    assert.match(h.message, /unvollständig: 1 Artikel fehlen bzw\. fehlerhaft/);
    assert.equal(srv.stats.connections, 1, 'Verbindung blieb erhalten');
    assert.equal(srv.stats.bodyRequests, rel.articles.size - 1, 'ungültige ID wird nicht gesendet');
    const [s] = (await api(app, 'GET', '/api/state')).servers;
    assert.deepEqual([s.errors, s.lastError], [0, null]);
    assert.ok(!(await logLines(app)).some((l) => l.includes('neuer Versuch in')));
  } finally { await stopApp(app); }
});

test('Löschen während des Ladens → Ordner wird nicht wieder angelegt', { skip }, async () => {
  const rel = makeTestRelease(Array.from({ length: 30 }, (_, i) => ({ name: `f${i}.bin`, data: randomBytes(3000) })), { segmentSize: 1000 });
  const srv = await startMockNntp({ articles: rel.articles, username: 'u', password: 'p', latencyMs: 3 });
  mocks.push(srv);
  const app = await startApp('loeschen', [{ port: srv.port, priority: 0 }], (c) => { c.servers[0].connections = 20; });
  try {
    for (let i = 0; i < 25; i++) {
      const before = srv.stats.bodyRequests;
      const id = await addNzb(app, rel.nzbXml, `Weg.${i}.nzb`);
      while (srv.stats.bodyRequests <= before + i % 5) await sleep(1);
      await api(app, 'DELETE', `/api/jobs/${id}?files=1`);
    }
    await sleep(1000);
    const st = await api(app, 'GET', '/api/state');
    assert.deepEqual([st.queue.length, st.history.length], [0, 0]);
    assert.deepEqual(readdirSync(app.dirs.inc), []);
  } finally { await stopApp(app); }
});

test('0.6.3 B1a: neue x.nzb neben der Markierung einer offenen Übernahme → beide übernommen, ohne Meldung', { skip }, async () => {
  const { app, watch, jobId } = await crashAfterSave('b1a');
  dropNzb(watch, 'test.nzb', tinyNzb(1));
  const app2 = { ...app, proc: launch(app) };
  try {
    await waitPing(app2.base);
    await waitFor('zweites Archiv', async () => existsSync(join(watch, 'test.nzb.hinzugefuegt.1')), 20_000, app2);
    assert.deepEqual(readdirSync(watch).sort(), ['test.nzb.hinzugefuegt', 'test.nzb.hinzugefuegt.1']);
    const q = (await api(app2, 'GET', '/api/state')).queue;
    assert.equal(q.length, 2);
    assert.equal(q[0].id, jobId);
    assert.deepEqual(await watchLog(app2), []);
  } finally { await stopApp(app2); }
});

test('0.6.3 B2: Quittung ohne jobId (0.6.2) → archiviert, kein erneuter Import', { skip }, async () => {
  const { app, watch } = await crashAfterSave('b2-alt');
  const q = readQueue(app);
  delete q.watchPending[0].jobId;
  q.jobs = [];
  writeFileSync(join(app.data, 'queue.json'), JSON.stringify(q));
  rmSync(join(app.data, 'queue.json.bak'), { force: true });
  const app2 = { ...app, proc: launch(app) };
  try {
    await waitPing(app2.base);
    await waitFor('Archiviert', async () => existsSync(join(watch, 'test.nzb.hinzugefuegt')), 15_000, app2);
    await sleep(6000);
    assert.equal((await api(app2, 'GET', '/api/state')).queue.length, 0);
    assert.deepEqual(readdirSync(watch), ['test.nzb.hinzugefuegt']);
  } finally { await stopApp(app2); }
});
