// NZB-Links (nzblnk:) im fertigen Programm: Suchseiten und Direktsuche gegen Mock-Server, nie gegen echte.
//   NEOBINZ_BIN=C:\…\neobinz.exe node --test tests/nzblnk.test.ts
import assert from 'node:assert/strict';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { createServer as createNetServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { defaultConfig, serverConfig } from './helpers/config.ts';
import { makeTestRelease } from './helpers/make-nzb.ts';
import { startMockNntp, type MockNntpOptions } from './helpers/mock-nntp.ts';

const BIN = process.env.NEOBINZ_BIN ?? '';
const skip = !BIN || !existsSync(BIN) ? 'NEOBINZ_BIN nicht gesetzt' : false;
const home = mkdtempSync(join(tmpdir(), 'neobinz-links-'));
const procs: ChildProcess[] = [];
const closers: Array<() => unknown> = [];
after(async () => {
  for (const p of procs) if (p.exitCode === null) p.kill();
  for (const c of closers) await c();
  await sleep(300);
  try { rmSync(home, { recursive: true, force: true }); } catch { /* Windows hält evtl. noch Dateien */ }
});
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// Ports 7200–7249 (rust-binary.test.ts: 7100–7149, install-port.test.ts: 7150–7199)
let nextPort = Math.floor(Math.random() * 50);
async function freePort(): Promise<number> {
  for (let i = 0; i < 50; i++) {
    const p = 7200 + (nextPort++ % 50);
    if (await new Promise<boolean>((res) => {
      const s = createNetServer();
      s.once('error', () => res(false));
      s.listen(p, '127.0.0.1', () => s.close(() => res(true)));
    })) return p;
  }
  throw new Error('kein freier Port');
}

interface App { base: string; args: string[]; env: NodeJS.ProcessEnv }
async function startApp(sub: string, sites: string, nntpPort: number | null, tweak?: (c: any) => void): Promise<App> {
  const data = join(home, sub, 'data');
  mkdirSync(data, { recursive: true });
  const cfg = defaultConfig();
  Object.assign(cfg, { downloadDir: join(home, sub, 'inc'), completeDir: join(home, sub, 'done'), minFreeSpaceMB: 0 });
  cfg.ui.port = await freePort();
  cfg.ui.openWindow = false;
  if (nntpPort) cfg.servers = [serverConfig({ port: nntpPort })];
  tweak?.(cfg);
  writeFileSync(join(data, 'config.json'), JSON.stringify(cfg));
  const app = {
    base: `http://127.0.0.1:${cfg.ui.port}`,
    args: ['--no-window', '--data', data, '--port', String(cfg.ui.port)],
    env: { ...process.env, NEOBINZ_TEST_FAST: '1', NEOBINZ_TEST_NZBSITES: sites },
  };
  procs.push(spawn(BIN, app.args, { stdio: 'ignore', env: app.env }));
  await until('Start', async () => (await fetch(`${app.base}/api/ping`)).ok);
  return app;
}
async function api(app: App, method: string, path: string, body?: unknown): Promise<any> {
  const r = await fetch(app.base + path, { method, headers: { 'X-NeoBinz': '1', 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  const j: any = await r.json();
  if (!r.ok) throw new Error(`HTTP ${r.status}: ${j.error}`);
  return j;
}
async function until<T>(what: string, fn: () => Promise<T | false | undefined | null>, ms = 30_000): Promise<T> {
  let last: unknown;
  for (const t0 = Date.now(); Date.now() - t0 < ms; await sleep(100)) {
    try { const v = await fn(); if (v) return v; } catch (e) { last = e; }
  }
  throw new Error(`Zeitüberschreitung: ${what} ${last ?? ''}`);
}
const search = (app: App, id: string, status: string) => until(`Suche ${status}`, async () => {
  const l = (await api(app, 'GET', '/api/nzblnk')).links.find((x: any) => x.id === id);
  if (l && l.status !== 'searching' && l.status !== status) throw new Error(JSON.stringify(l));
  return l?.status === status ? l : null;
});

/** Mock der drei Suchseiten; nur NZBKing kennt etwas. */
async function startSites(nzb: () => string | null): Promise<{ url: string; seen: string[] }> {
  const seen: string[] = [];
  const s: Server = createServer((req, res) => {
    const u = req.url ?? '';
    seen.push(u);
    const xml = nzb();
    if (u.startsWith('/nzbindex/')) { res.statusCode = 503; return res.end(); }
    if (u.startsWith('/nzbking/?q=')) return res.end(xml ? '<a href="/nzb:k7/">NZB</a>' : '<p>nichts</p>');
    if (u === '/nzbking/nzb:k7/' && xml) return res.end(xml);
    res.end('<p>nichts</p>');
  });
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
  closers.push(() => { s.closeAllConnections(); s.close(); });
  return { url: `http://127.0.0.1:${(s.address() as AddressInfo).port}`, seen };
}

async function nntp(o: MockNntpOptions) {
  const m = await startMockNntp({ username: 'u', password: 'p', ...o });
  closers.push(() => m.close());
  return m;
}

/** Artikelübersicht einer Gruppe: 6000 Artikel im Minutenabstand, der gesuchte Post in der Mitte. */
function overview(nzbXml: string, header: string, mid: number): Map<number, string> {
  const lines: string[] = [];
  const files = [...nzbXml.matchAll(/<file[^>]*subject="([^"]*)"[\s\S]*?<\/file>/g)];
  files.forEach((f, i) => {
    const segs = [...f[0].matchAll(/<segment bytes="(\d+)" number="(\d+)">([^<]+)</g)];
    const name = /&quot;(.+?)&quot;/.exec(f[1])?.[1];
    for (const s of segs) lines.push(`${header} [${i + 1}/${files.length}] - "${name}" yEnc (${s[2]}/${segs.length})\tp <p@x>\tDATE\t<${s[3]}>\t\t${s[1]}\t100`);
  });
  const g = new Map<number, string>();
  for (let n = 0; n < 6000; n++) {
    const l = lines[n - 3000] ?? `anderer Post ${n} (1/1)\tp <p@x>\tDATE\t<${n}@fremd>\t\t700000\t100`;
    g.set(100_000 + n, l.replace('DATE', new Date((mid + (n - 3000) * 60) * 1000).toUTCString()));
  }
  return g;
}

test('NZB-Link: Suchseite liefert die NZB, Titel und Passwort kommen aus dem Link', { skip }, async () => {
  const data = randomBytes(250_000);
  const rel = makeTestRelease([{ name: 'daten.bin', data }]);
  const srv = await nntp({ articles: rel.articles });
  const sites = await startSites(() => rel.nzbXml);
  const app = await startApp('seite', sites.url, srv.port);
  // zweiter Programmstart mit Link (so ruft ihn der Browser auf): übergibt an die laufende Instanz
  const r = spawnSync(BIN, [...app.args, '--nzblnk', 'nzblnk:?h=Such.Mich-01&t=Mein%20Titel&p=ge%26heim'], { env: app.env, timeout: 20_000, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const [l] = (await api(app, 'GET', '/api/nzblnk')).links;
  assert.equal(l.title, 'Mein Titel');
  assert.ok(!JSON.stringify(l).includes('heim'), 'Passwort bleibt im Dienst');
  const done = await search(app, l.id, 'done');
  assert.match(done.message, /^NZBKing \(/);
  assert.deepEqual(done.sources.map((s: any) => [s.name, s.ok]), [['NZBIndex', false], ['NZBKing', true]]);
  const h = await until('Download', async () => (await api(app, 'GET', '/api/state')).history[0]);
  assert.deepEqual([h.name, h.status], ['Mein Titel', 'done']);
  assert.ok(readFileSync(join(h.path, 'daten.bin')).equals(data));
  assert.ok(sites.seen.includes('/nzbking/?q=Such+Mich-01'), sites.seen.join(' '));
  assert.ok(!sites.seen.some((u) => u.startsWith('/binsearch')), 'nach einem vollständigen Treffer ist Schluss');
  const log = JSON.stringify(await api(app, 'GET', '/api/log'));
  assert.ok(!log.includes('heim'), 'Passwort nicht im Protokoll');
});

test('NZB-Link: Fehler werden gemeldet, erneut suchen, abbrechen, Quellen abschalten', { skip }, async () => {
  let xml: string | null = null;
  const rel = makeTestRelease([{ name: 'x.bin', data: randomBytes(1000) }]);
  const sites = await startSites(() => xml);
  const app = await startApp('fehler', sites.url, null);
  for (const link of ['nzblnk:?t=ohneKopf', 'https://example.invalid/x.nzb', '']) await assert.rejects(api(app, 'POST', '/api/nzblnk', { link }), /HTTP 400/, link);
  const r = spawnSync(BIN, [...app.args, '--nzblnk', 'nzblnk:?t=ohneKopf'], { env: app.env, timeout: 20_000, encoding: 'utf8' });
  assert.equal(r.status, 1);

  const { id } = await api(app, 'POST', '/api/nzblnk', { link: 'nzblnk:?h=gibtsnicht&t=Titel' });
  const l = await search(app, id, 'failed');
  assert.match(l.message, /^Keine NZB gefunden – NZBIndex: antwortet mit HTTP 503/);
  assert.match(l.sources.at(-1).text, /kein Hauptserver/);
  // pausiert, damit der Auftrag ohne Server in der Warteschlange bleibt
  await api(app, 'POST', '/api/pause');
  xml = rel.nzbXml;
  const again = await api(app, 'POST', `/api/nzblnk/${id}/retry`);
  await search(app, again.id, 'done');
  assert.deepEqual((await api(app, 'GET', '/api/nzblnk')).links.map((x: any) => x.id), [again.id], 'der alte Eintrag ist weg');
  assert.equal((await api(app, 'GET', '/api/state')).queue[0].name, 'Titel');
  await api(app, 'DELETE', `/api/nzblnk/${again.id}`);
  assert.deepEqual((await api(app, 'GET', '/api/nzblnk')).links, []);
  await assert.rejects(api(app, 'DELETE', `/api/nzblnk/${again.id}`), /HTTP 404/);

  const cfg = await api(app, 'GET', '/api/config');
  cfg.nzblnk = { nzbindex: false, nzbking: false, binsearch: true, direct: false };
  assert.deepEqual((await api(app, 'PUT', '/api/config', cfg)).nzblnk, cfg.nzblnk);
  sites.seen.length = 0;
  await search(app, (await api(app, 'POST', '/api/nzblnk', { link: 'nzblnk:?h=nurbinsearch' })).id, 'failed');
  assert.deepEqual(sites.seen, ['/binsearch/search?q=nurbinsearch']);
  cfg.nzblnk.binsearch = false;
  await api(app, 'PUT', '/api/config', cfg);
  await assert.rejects(api(app, 'POST', '/api/nzblnk', { link: 'nzblnk:?h=x' }), /keine Suche eingeschaltet/);
});

test('NZB-Link: Direktsuche leiht sich Verbindungen, ein laufender Download geht danach weiter', { skip }, async () => {
  const mid = Math.floor(Date.now() / 1000) - 20 * 86400;
  const data = randomBytes(400_000);
  const wanted = makeTestRelease([{ name: 'gesucht.bin', data }]);
  const big = makeTestRelease([{ name: 'gross.bin', data: randomBytes(6_000_000) }], { segmentSize: 20_000 });
  const srv = await nntp({
    articles: new Map([...wanted.articles, ...big.articles]), latencyMs: 60, maxConnections: 4,
    groups: new Map([['alt.binaries.test', overview(wanted.nzbXml, 'Kennung.0815', mid)]]),
  });
  const sites = await startSites(() => null);
  const app = await startApp('direkt', sites.url, srv.port, (c) => { c.servers[0].connections = 4; });
  await fetch(`${app.base}/api/add?name=gross.nzb`, { method: 'POST', headers: { 'X-NeoBinz': '1' }, body: big.nzbXml });
  await until('4 Verbindungen', async () => (await api(app, 'GET', '/api/state')).servers[0].activeConnections === 4);
  const { id } = await api(app, 'POST', '/api/nzblnk', { link: `nzblnk:?h=kennung.0815&t=Gefunden&g=alt.binaries.fehlt&g=a.b.test&d=${mid}` });
  const l = await search(app, id, 'done');
  assert.match(l.message, /^Direktsuche \(/);
  assert.ok(srv.stats.overviews > 0);
  assert.equal(srv.stats.limitRejects, 0, 'nie mehr Verbindungen als erlaubt');
  const hist = await until('beide fertig', async () => { const h = (await api(app, 'GET', '/api/state')).history; return h.length === 2 ? h : null; }, 60_000);
  assert.deepEqual(hist.map((h: any) => [h.name, h.status]).sort(), [['Gefunden', 'done'], ['gross', 'done']]);
  const h = hist.find((x: any) => x.name === 'Gefunden');
  assert.ok(readFileSync(join(h.path, 'gesucht.bin')).equals(data), readdirSync(h.path).join(' '));
});

test('NZB-Link: Abbrechen während der Direktsuche gibt die Verbindungen zurück', { skip }, async () => {
  const mid = Math.floor(Date.now() / 1000) - 86400;
  const rel = makeTestRelease([{ name: 'a.bin', data: randomBytes(300_000) }]);
  const srv = await nntp({ articles: rel.articles, latencyMs: 700, maxConnections: 2, groups: new Map([['alt.binaries.test', overview(rel.nzbXml, 'abc', mid)]]) });
  const sites = await startSites(() => null);
  const app = await startApp('abbruch', sites.url, srv.port, (c) => { c.servers[0].connections = 2; });
  const { id } = await api(app, 'POST', '/api/nzblnk', { link: `nzblnk:?h=abc&g=a.b.test&d=${mid}` });
  await until('Direktsuche läuft', async () => srv.stats.overviews > 0);
  await api(app, 'DELETE', `/api/nzblnk/${id}`);
  srv.opts.latencyMs = 0;
  await fetch(`${app.base}/api/add?name=a.nzb`, { method: 'POST', headers: { 'X-NeoBinz': '1' }, body: rel.nzbXml });
  const h = await until('Download', async () => (await api(app, 'GET', '/api/state')).history[0]);
  assert.equal(h.status, 'done', h.message);
});
