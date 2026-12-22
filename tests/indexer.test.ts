// Indexer-Suche: REST-API v1 und Newznab, gegen lokale Mock-Server.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type ServerResponse, type Server } from 'node:http';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';

const home = mkdtempSync(join(tmpdir(), 'neobinz-indexer-'));
process.env.NEOBINZ_HOME = join(home, 'data');

const { searchIndexers, fetchNzb, testIndexer, indexerCategories, parseNewznab, tmBase, nzBase } = await import('../src/indexer.ts');
const { normalizeIndexer, defaultConfig } = await import('../src/config.ts');
const { Engine } = await import('../src/engine.ts');
const { startHttpServer } = await import('../src/server.ts');
const { makeTestRelease } = await import('./helpers/make-nzb.ts');

const KEY = 'tm-geheim-1234567890';
const rel = makeTestRelease([{ name: 'datei.bin', data: randomBytes(20_000) }], { segmentSize: 100_000 });
const servers: Server[] = [];
after(() => { for (const s of servers) s.close(); });

function listen(handler: (req: IncomingMessage, res: ServerResponse) => void): Promise<{ url: string; seen: IncomingMessage[] }> {
  const seen: IncomingMessage[] = [];
  const s = createServer((req, res) => { seen.push(req); handler(req, res); });
  servers.push(s);
  return new Promise((r) => s.listen(0, '127.0.0.1', () => r({ url: `http://127.0.0.1:${(s.address() as any).port}`, seen })));
}
const json = (res: ServerResponse, code: number, body: unknown) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };

// „CDN“ auf anderem Port = andere Herkunft: darf den Schlüssel nie sehen
const cdn = await listen((req, res) => { res.writeHead(200, { 'Content-Type': 'application/x-nzb' }); res.end(rel.nzbXml); });

let rateLimited = false;
const tm = await listen((req, res) => {
  const u = new URL(req.url ?? '/', 'http://x');
  if (u.pathname === '/api/v1/caps') return json(res, 200, { categories: [{ id: 4000, name: 'PC', subcategories: [{ id: 4050, name: 'Games' }] }], genres: new Array(50).fill({ id: 1, name: 'x' }) });
  if (req.headers['x-api-key'] !== KEY) return json(res, 401, { error: { status: 401, code: 'unauthorized', message: 'Invalid API key.' } });
  if (rateLimited) return json(res, 429, { error: { status: 429, code: 'rate_limited', message: 'Too many requests.', retry_after: 60 } });
  if (u.pathname === '/api/v1/search') {
    assert.equal(u.searchParams.get('q'), 'Linux ISO');
    return json(res, 200, {
      meta: {}, pagination: { limit: 100, offset: 0, total: 2 }, user: {},
      items: [
        { guid: 'g1', title: 'Linux.Mint.22.x64-GRP', category: { id: 4020, name: 'PC > ISO' }, size: 2_900_000_000, files: 40, grabs: 12, comments: 1, password: 0, posted_at: '2026-12-01T10:00:00Z', usenet_at: '2026-12-01T09:00:00Z', links: { details: 'https://indexer.example/details/g1', download: 'x' } },
        { guid: 'g2', title: 'Geschuetzt.Release-GRP', category: { id: 4020, name: 'PC > ISO' }, size: 100, files: 1, comments: 0, password: 2, posted_at: '2026-12-02T10:00:00Z', usenet_at: '2026-12-02T10:00:00Z', links: {} },
        { title: 'ohne guid wird ignoriert' },
      ],
    });
  }
  if (u.pathname === '/api/v1/user') return json(res, 200, { user: { username: 'daniel' }, limits: { api_current: 3, api_max: 1000, download_current: 1, download_max: 100 } });
  if (u.pathname === '/api/v1/releases/g1/download') { res.writeHead(302, { Location: `${cdn.url}/nzb/g1.nzb?token=einmalig` }); return res.end(); }
  if (u.pathname === '/api/v1/releases/g2/download') return json(res, 200, { error: { status: 404, code: 'not_found', message: 'Resource not found.' } });
  json(res, 404, { error: { message: 'nope' } });
});

const tmIx = normalizeIndexer({ id: 'tm', type: 'treasuremaps', url: tm.url, apiKey: KEY });

test('REST-API: Basis-URL wird ergänzt, Newznab-Endpunkt ebenso', () => {
  assert.equal(tmBase('https://indexer.example/'), 'https://indexer.example/api/v1');
  assert.equal(tmBase('https://indexer.example/api/v1'), 'https://indexer.example/api/v1');
  assert.equal(nzBase('https://idx.example'), 'https://idx.example/api');
  assert.equal(normalizeIndexer({ type: 'treasuremaps' }).url, '', 'keine voreingestellte Adresse');
  assert.equal(normalizeIndexer({ type: 'treasuremaps' }).name, 'Indexer');
  assert.equal(normalizeIndexer({ url: 'idx.example', type: 'newznab' }).url, 'https://idx.example');
});

test('REST-API: Suche liefert Treffer mit Größe, Kategorie, Passwort-Status', async () => {
  const r = await searchIndexers([tmIx], { q: 'Linux ISO' });
  assert.deepEqual(r.errors, []);
  assert.equal(r.total, 2);
  assert.equal(r.items.length, 2);
  const [a, b] = r.items;
  assert.equal(a.title, 'Linux.Mint.22.x64-GRP');
  assert.equal(a.sizeBytes, 2_900_000_000);
  assert.equal(a.category, 'PC > ISO');
  assert.equal(a.grabs, 12);
  assert.equal(a.postedAt, Date.parse('2026-12-01T10:00:00Z'));
  assert.equal(b.password, 2);
  assert.equal(tm.seen.at(-1)!.headers['x-api-key'], KEY, 'Schlüssel im Header, nicht in der URL');
  assert.ok(!tm.seen.at(-1)!.url!.includes(KEY));
});

test('REST-API: NZB-Download folgt der Weiterleitung, ohne den Schlüssel weiterzugeben', async () => {
  const xml = await fetchNzb(tmIx, 'g1');
  assert.match(xml, /<nzb/);
  const got = cdn.seen.at(-1)!;
  assert.equal(got.headers['x-api-key'], undefined, 'CDN sieht keinen API-Schlüssel');
  assert.match(got.url!, /token=einmalig/);
  await assert.rejects(fetchNzb(tmIx, 'g2'), /Keine NZB-Datei erhalten: Resource not found/);
});

test('REST-API: falscher Schlüssel und Limit geben klare Meldungen', async () => {
  const bad = normalizeIndexer({ id: 'bad', type: 'treasuremaps', url: tm.url, apiKey: 'falsch' });
  const r = await searchIndexers([bad], { q: 'Linux ISO' });
  assert.equal(r.items.length, 0);
  assert.equal(r.errors[0].message, 'API-Schlüssel ungültig oder fehlt');
  assert.deepEqual(await testIndexer(bad), { ok: false, message: 'API-Schlüssel ungültig oder fehlt' });
  const ok = await testIndexer(tmIx);
  assert.equal(ok.ok, true);
  assert.match(ok.message, /angemeldet als daniel · API 3\/1000 heute · Downloads 1\/100 heute/);
  rateLimited = true;
  try {
    const l = await searchIndexers([tmIx], { q: 'Linux ISO' });
    assert.match(l.errors[0].message, /Abfragelimit erreicht – erneut in 60 s/);
  } finally { rateLimited = false; }
});

test('REST-API: Kategorien (ohne Schlüssel, zwischengespeichert)', async () => {
  const before = tm.seen.length;
  const c1 = await indexerCategories(tmIx);
  const c2 = await indexerCategories(tmIx);
  assert.deepEqual(c1, [{ id: 4000, name: 'PC', subcategories: [{ id: 4050, name: 'Games' }] }]);
  assert.deepEqual(c2, c1);
  assert.equal(tm.seen.length - before, 1, 'nur eine Anfrage');
});

test('Kein aktiver Indexer → verständlicher Fehler; ein kaputter Indexer stoppt die anderen nicht', async () => {
  await assert.rejects(searchIndexers([], { q: 'x' }), /Kein Indexer eingerichtet/);
  await assert.rejects(searchIndexers([{ ...tmIx, enabled: false }], { q: 'x' }), /Kein Indexer eingerichtet/);
  const dead = normalizeIndexer({ id: 'dead', name: 'Tot', type: 'treasuremaps', url: 'http://127.0.0.1:1', apiKey: 'x' });
  const r = await searchIndexers([dead, tmIx], { q: 'Linux ISO' });
  assert.equal(r.items.length, 2);
  assert.equal(r.errors.length, 1);
  assert.match(r.errors[0].message, /Indexer nicht erreichbar/);
  assert.equal(r.items[0].guid, 'g2', 'mehrere Indexer: neueste zuerst');
});

test('Newznab: RSS-Antwort wird gelesen, Fehlercode 100 = Schlüssel ungültig', () => {
  const ix = normalizeIndexer({ id: 'nz', name: 'NZ', type: 'newznab', url: 'https://idx.example', apiKey: 'k123' });
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:newznab="http://www.newznab.com/DTD/2010/feeds/attributes/"><channel>
<newznab:response offset="0" total="57"/>
<item><title>Film.2026.German.1080p &amp; Mehr-GRP</title><guid isPermaLink="true">https://idx.example/details/abc123</guid>
<link>https://idx.example/getnzb/abc123.nzb&amp;i=1&amp;r=k123</link><comments>https://idx.example/details/abc123#comments</comments>
<pubDate>Tue, 01 Dec 2026 10:00:00 +0000</pubDate><category>Movies &gt; HD</category>
<enclosure url="https://idx.example/getnzb/abc123.nzb" length="123" type="application/x-nzb"/>
<newznab:attr name="category" value="2040"/><newznab:attr name="size" value="4500000000"/><newznab:attr name="grabs" value="7"/><newznab:attr name="password" value="1"/></item>
</channel></rss>`;
  const r = parseNewznab(ix, xml);
  assert.equal(r.total, 57);
  const it = r.items[0];
  assert.equal(it.title, 'Film.2026.German.1080p & Mehr-GRP');
  assert.equal(it.guid, 'abc123');
  assert.equal(it.sizeBytes, 4_500_000_000);
  assert.equal(it.categoryId, 2040);
  assert.equal(it.category, 'Movies > HD');
  assert.equal(it.grabs, 7);
  assert.equal(it.password, 1);
  assert.equal(it.detailsUrl, 'https://idx.example/details/abc123');
  assert.equal(it.downloadUrl, 'https://idx.example/getnzb/abc123.nzb&i=1&r=k123');
  assert.throws(() => parseNewznab(ix, '<error code="100" description="Incorrect user credentials"/>'), /API-Schlüssel ungültig/);
});

test('HTTP-API: Suche über NeoBinz und „Laden“ legt den Job an – Download-Links bleiben im Dienst', async () => {
  const nzLinkHits: string[] = [];
  const nz = await listen((req, res) => {
    const u = new URL(req.url ?? '/', 'http://x');
    if (u.pathname === '/api' && u.searchParams.get('t') === 'search') {
      res.writeHead(200, { 'Content-Type': 'application/rss+xml' });
      return res.end(`<rss><channel><item><title>Newznab.Release-GRP</title><guid>nz1</guid><link>${nzUrl}/dl/nz1?apikey=nzkey</link><newznab:attr name="size" value="999"/></item></channel></rss>`);
    }
    if (u.pathname === '/dl/nz1') { nzLinkHits.push(req.url!); res.writeHead(200); return res.end(rel.nzbXml); }
    res.writeHead(404); res.end();
  });
  const nzUrl = nz.url;
  const cfg = defaultConfig();
  cfg.downloadDir = join(home, 'inc'); cfg.completeDir = join(home, 'done'); cfg.minFreeSpaceMB = 0;
  cfg.indexers = [tmIx, normalizeIndexer({ id: 'nz', name: 'NZ', type: 'newznab', url: nz.url, apiKey: 'nzkey' })];
  cfg.ui.port = await new Promise<number>((r) => { const s = createServer().listen(0, '127.0.0.1', () => { const p = (s.address() as any).port; s.close(() => r(p)); }); });
  const engine = new Engine(cfg);
  await engine.start();
  let c = cfg;
  const server = await startHttpServer({ engine, getConfig: () => c, setConfig: async (n) => { c = n; }, launcher: { command: 'x', args: [] } });
  const base = `http://127.0.0.1:${cfg.ui.port}`;
  const H = { 'X-NeoBinz': '1', 'Content-Type': 'application/json' };
  try {
    const r = await (await fetch(`${base}/api/search?q=Linux%20ISO`, { headers: H })).json();
    assert.equal(r.items.length, 3);
    assert.ok(r.items.every((x: any) => x.downloadUrl === null), 'keine Download-Links (mit Schlüssel) an die Oberfläche');
    assert.ok(!JSON.stringify(r).includes('nzkey'));
    // REST-Treffer laden (pausiert, damit nichts heruntergeladen wird)
    const g = await (await fetch(`${base}/api/search/grab`, { method: 'POST', headers: H, body: JSON.stringify({ indexerId: 'tm', guid: 'g1', title: 'Linux.Mint.22.x64-GRP', paused: true }) })).json();
    assert.ok(g.id);
    // Newznab-Treffer: Link mit Schlüssel kommt aus dem Dienst, nicht vom Aufrufer
    const g2 = await fetch(`${base}/api/search/grab`, { method: 'POST', headers: H, body: JSON.stringify({ indexerId: 'nz', guid: 'nz1', title: 'Newznab.Release-GRP', paused: true, link: 'http://evil.example/x' }) });
    assert.equal(g2.status, 200);
    assert.equal(nzLinkHits.length, 1);
    const q = engine.state().queue;
    assert.deepEqual(q.map((j) => [j.name, j.status]), [['Linux.Mint.22.x64-GRP', 'paused'], ['Newznab.Release-GRP', 'paused']]);
    const bad = await fetch(`${base}/api/search/grab`, { method: 'POST', headers: H, body: JSON.stringify({ indexerId: 'tm', guid: 'g2', title: 'x' }) });
    assert.equal(bad.status, 502);
    assert.equal((await fetch(`${base}/api/search?q=`, { headers: H })).status, 400);
    assert.equal((await fetch(`${base}/api/search?q=x`)).status, 403, 'CSRF-Schutz gilt auch hier');
  } finally {
    server.close();
    await engine.stop();
  }
});

test('REST-API: leitet der Indexer die Suche um, bekommt das fremde Ziel den Schlüssel nicht', async () => {
  const fremd = await listen((req, res) => json(res, 200, { pagination: { total: 0 }, items: [] }));
  const umleiter = await listen((req, res) => { res.writeHead(302, { Location: `${fremd.url}/api/v1/search?q=x` }); res.end(); });
  const ix = normalizeIndexer({ id: 'u', type: 'treasuremaps', url: umleiter.url, apiKey: KEY });
  await searchIndexers([ix], { q: 'x' });
  await testIndexer(ix);
  assert.equal(umleiter.seen[0].headers['x-api-key'], KEY);
  assert.ok(fremd.seen.length >= 2);
  assert.ok(fremd.seen.every((r) => r.headers['x-api-key'] === undefined));
});

test('Adresse mit /api am Ende, Sortierung über mehrere Indexer, kaputte XML-Zeichen, CDATA', async () => {
  assert.equal(tmBase('https://indexer.example/api'), 'https://indexer.example/api/v1');
  const { sortItems } = await import('../src/indexer.ts');
  const items = [{ title: 'b', sizeBytes: 1, grabs: 5 }, { title: 'a', sizeBytes: 3, grabs: 1 }, { title: 'c', sizeBytes: 2, grabs: 9 }] as any[];
  sortItems(items, 'size_desc'); assert.deepEqual(items.map((x) => x.title), ['a', 'c', 'b']);
  sortItems(items, 'name_asc'); assert.deepEqual(items.map((x) => x.title), ['a', 'b', 'c']);
  sortItems(items, 'stats_desc'); assert.deepEqual(items.map((x) => x.title), ['c', 'b', 'a']);
  const ix = normalizeIndexer({ id: 'nz', type: 'newznab', url: 'https://idx.example', apiKey: 'k' });
  const r = parseNewznab(ix, '<rss><channel><item><title>Kaputt &#x110000; &#99999999; ok</title><guid>1</guid></item><item><title><![CDATA[A &amp; B]]></title><guid>2</guid></item></channel></rss>');
  assert.equal(r.items[0].title, 'Kaputt \ufffd \ufffd ok');
  assert.equal(r.items[1].title, 'A &amp; B');
});

test('Einstellungen: Passwörter und API-Schlüssel gehen nur maskiert an die Oberfläche und bleiben beim Speichern erhalten', async () => {
  const cfg = defaultConfig();
  cfg.downloadDir = join(home, 'inc2'); cfg.completeDir = join(home, 'done2');
  cfg.indexers = [tmIx];
  cfg.servers = [{ id: 's1', name: 'S', host: 'news.example', port: 563, ssl: true, rejectUnauthorized: true, username: 'u', password: 'nntp-geheim', connections: 2, priority: 0, enabled: true } as any];
  cfg.ui.port = await new Promise<number>((r) => { const s = createServer().listen(0, '127.0.0.1', () => { const p = (s.address() as any).port; s.close(() => r(p)); }); });
  const engine = new Engine(cfg);
  let c = cfg;
  const server = await startHttpServer({ engine, getConfig: () => c, setConfig: async (n) => { c = n; }, launcher: { command: 'x', args: [] } });
  const base = `http://127.0.0.1:${cfg.ui.port}`;
  const H = { 'X-NeoBinz': '1', 'Content-Type': 'application/json' };
  try {
    const got = await (await fetch(`${base}/api/config`, { headers: H })).json();
    const txt = JSON.stringify(got);
    assert.ok(!txt.includes(KEY) && !txt.includes('nntp-geheim'), 'keine Geheimnisse in GET /config');
    assert.match(got.indexers[0].apiKey, /^\u2022+$/);
    // unverändert zurückschicken → Geheimnisse bleiben
    const put = await (await fetch(`${base}/api/config`, { method: 'PUT', headers: H, body: JSON.stringify(got) })).json();
    assert.ok(!JSON.stringify(put).includes(KEY));
    assert.equal(c.indexers[0].apiKey, KEY);
    assert.equal(c.servers[0].password, 'nntp-geheim');
    // Test-Knopf mit maskiertem Schlüssel nutzt den gespeicherten
    const t = await (await fetch(`${base}/api/indexers/test`, { method: 'POST', headers: H, body: JSON.stringify(got.indexers[0]) })).json();
    assert.equal(t.ok, true);
    // neuer Schlüssel ersetzt den alten
    got.indexers[0].apiKey = 'neu-123';
    await fetch(`${base}/api/config`, { method: 'PUT', headers: H, body: JSON.stringify(got) });
    assert.equal(c.indexers[0].apiKey, 'neu-123');
  } finally { server.close(); }
});
