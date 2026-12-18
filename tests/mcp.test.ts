// KI-Schnittstelle (MCP): Protokoll, Werkzeuge und stdio-Betrieb gegen eine Schein-NeoBinz.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { createMcpHandler, makeTools, type Client } from '../src/mcp.ts';

const state = {
  version: '9.9.9', paused: false, speedBps: 5 * 1024 * 1024, speedLimitBps: 0, queueBytesLeft: 2 * 1024 ** 3, etaSec: 400, diskFreeBytes: 500 * 1024 ** 3,
  queue: [
    { id: 'j1', name: 'Mein.Film.2026.1080p', status: 'downloading', totalBytes: 4 * 1024 ** 3, doneBytes: 2 * 1024 ** 3, failedBytes: 0, progress: 0.5, speedBps: 5 * 1024 * 1024, etaSec: 400, password: null, category: null, added: 0, message: null, postProgress: null, postDetail: null, spaceNote: null, spaceBlocked: false, files: [] },
    { id: 'j2', name: 'Anderes.Release', status: 'paused', totalBytes: 1024 ** 3, doneBytes: 0, failedBytes: 0, progress: 0, speedBps: 0, etaSec: null, password: 'geheim', category: null, added: 0, message: 'Prüfe vorhandene Dateien … 3 von 10', postProgress: null, postDetail: null, spaceNote: null, spaceBlocked: false, files: [] },
  ],
  history: [{ id: 'h1', name: 'Fertig.Release', status: 'done', sizeBytes: 1024 ** 3, completedAt: Date.now() - 3_600_000, durationSec: 60, path: 'D:\\Fertig', message: 'Fertig: 1 Archiv entpackt', log: [] }],
  servers: [{ id: 's1', name: 'Provider', enabled: true, activeConnections: 20, errors: 0, lastError: null }],
  tools: { par2: 'x', sevenZip: 'y', unrar: null },
};
const items = [
  { indexerId: 'tm', indexer: 'Treasure-Maps', guid: 'g1', title: 'Mein.Film.2026.1080p', sizeBytes: 4 * 1024 ** 3, category: 'Movies > HD', categoryId: 2040, postedAt: Date.now() - 2 * 86_400_000, grabs: 12, files: 50, comments: 0, password: 0, detailsUrl: null, downloadUrl: null },
  { indexerId: 'tm', indexer: 'Treasure-Maps', guid: 'g2', title: 'Neues.Album.2026', sizeBytes: 300 * 1024 ** 2, category: 'Audio', categoryId: 3000, postedAt: Date.now() - 3_600_000, grabs: null, files: 12, comments: 0, password: 1, detailsUrl: null, downloadUrl: null },
];

function fakeClient() {
  const calls: Array<{ method: string; path: string; body?: any }> = [];
  const client: Client = {
    async get(path) {
      calls.push({ method: 'GET', path });
      if (path === '/api/state') return structuredClone(state) as any;
      if (path.startsWith('/api/search?')) return { items: structuredClone(items), total: 2, errors: [] } as any;
      if (path === '/api/config') return { indexers: [{ id: 'tm', name: 'Treasure-Maps', apiKey: '••••••••' }] } as any;
      if (path === '/api/log') return [{ time: 1, level: 'info', msg: 'alles gut' }, { time: 2, level: 'warn', msg: '[Mein.Film] 3 Artikel fehlen' }] as any;
      throw new Error('unerwartet ' + path);
    },
    async send(method, path, body) {
      calls.push({ method, path, body });
      if (path === '/api/search/grab') return { id: 'neu1' } as any;
      return { ok: true } as any;
    },
  };
  return { client, calls };
}

const call = async (handle: any, name: string, args: any = {}) => {
  const r = await handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });
  return { text: r.result.content[0].text as string, isError: !!r.result.isError };
};

test('initialize, tools/list, unbekannte Methoden', async () => {
  const handle = createMcpHandler(makeTools(fakeClient().client), '1.2.3');
  const init = await handle({ jsonrpc: '2.0', id: 0, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } } });
  assert.equal(init!.result.protocolVersion, '2025-06-18');
  assert.equal(init!.result.serverInfo.name, 'neobinz');
  assert.ok(init!.result.capabilities.tools);
  assert.equal(await handle({ jsonrpc: '2.0', method: 'notifications/initialized' }), null);
  const list = await handle({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
  const names = list!.result.tools.map((t: any) => t.name);
  for (const n of ['search', 'download', 'add_nzb', 'status', 'history', 'pause', 'resume', 'remove_job', 'log']) assert.ok(names.includes(n), n);
  assert.equal(list!.result.tools.find((t: any) => t.name === 'remove_job').annotations.destructiveHint, true);
  const bad = await handle({ jsonrpc: '2.0', id: 3, method: 'gibtsnicht' });
  assert.equal(bad!.error.code, -32601);
  const unknownTool = await handle({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'xyz' } });
  assert.equal(unknownTool!.error.code, -32602);
});

test('search nummeriert Treffer, markiert Bekanntes, download lädt per Nummer', async () => {
  const { client, calls } = fakeClient();
  const handle = createMcpHandler(makeTools(client), '1');
  const s = await call(handle, 'search', { query: 'film', limit: 5, sort: 'size_desc', max_age_days: 30 });
  assert.equal(s.isError, false);
  assert.match(s.text, /1\. Mein\.Film\.2026\.1080p/);
  assert.match(s.text, /schon in der Warteschlange/);
  assert.match(s.text, /2\. Neues\.Album\.2026[\s\S]*evtl\. Passwort/);
  assert.match(s.text, /vor|Alter 2 Tage/);
  const q = calls.find((c) => c.path.startsWith('/api/search?'))!.path;
  assert.match(q, /q=film/); assert.match(q, /limit=5/); assert.match(q, /sort=size_desc/); assert.match(q, /maxage=30/);
  const d = await call(handle, 'download', { numbers: [2, 7] });
  const grab = calls.find((c) => c.path === '/api/search/grab')!;
  assert.deepEqual(grab.body, { indexerId: 'tm', guid: 'g2', title: 'Neues.Album.2026', paused: false });
  assert.match(d.text, /Nr\. 2: „Neues\.Album\.2026“.*Warteschlange.*neu1/);
  assert.match(d.text, /Nr\. 7: gibt es in der letzten Suche nicht/);
});

test('download ohne vorherige Suche → verständlicher Fehler', async () => {
  const handle = createMcpHandler(makeTools(fakeClient().client), '1');
  const d = await call(handle, 'download', { numbers: [1] });
  assert.equal(d.isError, true);
  assert.match(d.text, /erst „search“/);
});

test('status, Job per Namensteil pausieren, entfernen, Limit, Protokoll', async () => {
  const { client, calls } = fakeClient();
  const handle = createMcpHandler(makeTools(client), '1');
  const st = await call(handle, 'status');
  assert.match(st.text, /NeoBinz 9\.9\.9 – lädt mit 5,00 MB\/s/);
  assert.match(st.text, /Mein\.Film\.2026\.1080p\n {3}ID j1 · lädt · 50,0 % von 4,00 GB/);
  assert.match(st.text, /Prüfe vorhandene Dateien … 3 von 10/);
  assert.doesNotMatch(st.text, /geheim/, 'Archiv-Passwort wird nicht ausgegeben');
  await call(handle, 'pause', { job: 'anderes' });
  assert.ok(calls.some((c) => c.method === 'POST' && c.path === '/api/jobs/j2/pause'));
  const amb = await call(handle, 'pause', { job: 'e' });
  assert.equal(amb.isError, true); assert.match(amb.text, /mehrdeutig/);
  await call(handle, 'pause');
  assert.ok(calls.some((c) => c.path === '/api/pause'));
  await call(handle, 'remove_job', { job: 'j1', delete_files: true });
  assert.ok(calls.some((c) => c.method === 'DELETE' && c.path === '/api/jobs/j1?files=1'));
  await call(handle, 'set_speed_limit', { mb_per_s: 2.5 });
  assert.deepEqual(calls.find((c) => c.path === '/api/speedlimit')!.body, { bps: 2621440 });
  const log = await call(handle, 'log', { problems_only: true });
  assert.match(log.text, /WARN \[Mein\.Film\] 3 Artikel fehlen/);
  assert.doesNotMatch(log.text, /alles gut/);
  const h = await call(handle, 'history');
  assert.match(h.text, /Fertig\.Release[\s\S]*fertig · 1,00 GB/);
});

test('stdio: --mcp spricht mit der laufenden Instanz, stdout bleibt sauber', async () => {
  const srv = http.createServer((req, res) => {
    if (req.headers['x-neobinz'] !== '1' && req.url !== '/api/ping') { res.writeHead(403); return res.end(); }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    if (req.url === '/api/ping') return res.end(JSON.stringify({ app: 'neobinz', version: '9.9.9', windows: 0 }));
    if (req.url === '/api/state') return res.end(JSON.stringify(state));
    res.end('{}');
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
  const port = (srv.address() as any).port;
  const data = mkdtempSync(join(tmpdir(), 'neobinz-mcp-'));
  writeFileSync(join(data, 'config.json'), JSON.stringify({ ui: { host: '127.0.0.1', port } }));
  const child = spawn(process.execPath, [join(import.meta.dirname, '..', 'src', 'main.ts'), '--mcp', '--data', data], { stdio: ['pipe', 'pipe', 'pipe'] });
  const lines: any[] = [];
  const rl = createInterface({ input: child.stdout! });
  rl.on('line', (l) => lines.push(JSON.parse(l))); // jede Zeile muss gültiges JSON sein
  const send = (m: any) => child.stdin!.write(JSON.stringify(m) + '\n');
  const waitId = async (id: number) => {
    const t0 = Date.now();
    while (!lines.some((l) => l.id === id)) { if (Date.now() - t0 > 15_000) throw new Error('keine Antwort ' + id); await new Promise((r) => setTimeout(r, 20)); }
    return lines.find((l) => l.id === id);
  };
  try {
    send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } } });
    assert.equal((await waitId(1)).result.serverInfo.name, 'neobinz');
    send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    send({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'status', arguments: {} } });
    const r = await waitId(2);
    assert.match(r.result.content[0].text, /NeoBinz 9\.9\.9/);
    child.stdin!.write('kein json\n');
    await new Promise((r2) => setTimeout(r2, 200));
    assert.ok(lines.some((l) => l.error?.code === -32700));
  } finally {
    child.stdin!.end();
    await new Promise((r) => child.on('exit', r));
    srv.close();
  }
});
