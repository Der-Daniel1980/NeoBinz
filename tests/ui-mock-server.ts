// Mock-Server für die NeoBinz-Oberfläche: node tests/ui-mock-server.ts  (Port 6799)
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openSettings, sealSettings } from './helpers/settings-file.ts';
import type { Config, FileView, HistoryView, JobView, LogEntry, ServerConfig, StateView } from './helpers/api-types.ts';

const PORT = Number(process.env.PORT || 6799);
const UI_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'ui');
const MB = 1048576;

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml', '.webmanifest': 'application/manifest+json', '.json': 'application/json',
};

function mkFiles(base: string, n: number, sizeEach: number): FileView[] {
  const files: FileView[] = [];
  for (let i = 0; i < n; i++) {
    const segs = Math.round(sizeEach / 750000);
    files.push({ name: `${base}.part${String(i + 1).padStart(2, '0')}.rar`, totalBytes: sizeEach, doneBytes: 0, segmentsTotal: segs, segmentsDone: 0, segmentsFailed: 0, isPar2: false });
  }
  files.push({ name: `${base}.par2`, totalBytes: 40000, doneBytes: 0, segmentsTotal: 1, segmentsDone: 0, segmentsFailed: 0, isPar2: true });
  files.push({ name: `${base}.vol000+01.par2`, totalBytes: sizeEach / 2, doneBytes: 0, segmentsTotal: Math.round(sizeEach / 1500000), segmentsDone: 0, segmentsFailed: 0, isPar2: true });
  return files;
}
function mkJob(id: string, name: string, files: FileView[], status: JobView['status'], password: string | null): JobView {
  const total = files.reduce((a, f) => a + f.totalBytes, 0);
  return { id, name, status, totalBytes: total, doneBytes: 0, failedBytes: 0, progress: 0, speedBps: 0, etaSec: null, password, category: null, added: Date.now(), message: null, postProgress: null, postDetail: null, spaceNote: null, spaceBlocked: false, files };
}

let queue: JobView[] = [
  mkJob('j1', 'Ubuntu.Server.24.04.ISO-NEO', mkFiles('ubuntu', 6, 150 * MB), 'downloading', null),
  mkJob('j2', 'Beispiel.Dokumentation.2026.GERMAN', mkFiles('doku', 4, 80 * MB), 'queued', 'geheim'),
  mkJob('j3', 'Backup.Archiv.Q4', mkFiles('backup', 3, 200 * MB), 'paused', null),
];
queue.push(
  { ...mkJob('j4', 'Film.Sammlung.2026.GERMAN.1080p', mkFiles('film', 4, 500 * MB), 'extracting', null), postProgress: 42, postDetail: 'Entpacke film.part01.rar (1 von 2)' },
  { ...mkJob('j5', 'Musik.Album.FLAC', mkFiles('musik', 2, 60 * MB), 'verifying', null), postProgress: null, postDetail: 'Lade Reparaturdaten' },
);
queue[1].spaceBlocked = true;
queue[1].spaceNote = 'Nicht genug Speicherplatz (benötigt ca. 480 GB, frei 412 GB auf C:\\, inkl. Entpacken)';
queue[0].spaceNote = 'Speicher reicht zum Laden, aber vermutlich nicht zum Entpacken (benötigt ca. 1,9 GB, frei 1,2 GB auf D:\\)';
queue[0].files[1].segmentsFailed = 2;
queue[0].files[1].segmentsDone = 1;

let history: HistoryView[] = [
  { id: 'h1', name: 'Linux.Mint.22.ISO', status: 'done', sizeBytes: 2.9 * 1024 * MB, completedAt: Date.now() - 3600e3, durationSec: 842, path: 'C:\\Downloads\\NeoBinz\\Linux.Mint.22.ISO', message: 'Erfolgreich entpackt', log: ['Prüfe par2…', 'Alle Dateien in Ordnung', 'Entpacke 12 Archive…', 'Fertig'] },
  { id: 'h2', name: 'Defekter.Download.Test', status: 'failed', sizeBytes: 1.2 * 1024 * MB, completedAt: Date.now() - 7200e3, durationSec: 320, path: 'C:\\Downloads\\NeoBinz\\temp\\Defekter.Download.Test', message: 'Reparatur nicht möglich: 14 Blöcke fehlen, nur 6 par2-Blöcke verfügbar', log: ['Prüfe par2…', 'Beschädigt: 14 Blöcke fehlen', 'Reparatur nicht möglich'] },
  { id: 'h3', name: 'Foto.Sammlung.2025', status: 'done', sizeBytes: 640 * MB, completedAt: Date.now() - 86400e3, durationSec: 190, path: 'C:\\Downloads\\NeoBinz\\Foto.Sammlung.2025', message: 'OK', log: [] },
];

let config: Config = {
  indexers: [{ id: 'tm', name: 'Mein Indexer', type: 'treasuremaps', url: 'https://indexer.example', apiKey: 'demo-schluessel', enabled: true }],
  servers: [{ id: 's1', name: 'Mein Usenet-Provider', host: 'news.example.com', port: 563, ssl: true, rejectUnauthorized: true, username: 'benutzer', password: 'geheim123', connections: 20, priority: 0, enabled: true }],
  downloadDir: 'C:\\Downloads\\NeoBinz\\temp', completeDir: 'C:\\Downloads\\NeoBinz', watchDir: '',
  speedLimitBps: 0, minFreeSpaceMB: 1024,
  post: { par2: true, extract: true, deleteArchives: true, deletePar2: true, cleanupAll: false, stripRootFolder: true, script: '' },
  tools: { par2: '', sevenZip: '', unrar: '' },
  nzblnk: { nzbindex: true, nzbking: true, binsearch: true, direct: true },
  ui: { language: 'de', theme: 'auto', host: '127.0.0.1', port: 6790, apiKey: 'mockapikey0123456789abcdef', openWindow: true, autoUpdate: true },
};
let tools = { par2: 'C:\\tools\\par2.exe' as string | null, sevenZip: 'C:\\Program Files\\7-Zip\\7z.exe' as string | null, unrar: null as string | null };
let paused = false;

const logs: LogEntry[] = [];
const sseClients = new Set<http.ServerResponse>();
function broadcast(event: string, data: unknown) { for (const c of sseClients) c.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`); }

/** Gespielte Suche zu einem NZB-Link: „fehlt“ im Titel endet erfolglos, sonst findet die Direktsuche etwas. */
interface LinkView { id: string; title: string; status: string; step: string; percent: number | null; sources: { name: string; text: string; ok: boolean }[]; message: string; added: number }
let links: LinkView[] = [];
function startLink(link: string) {
  const title = new URLSearchParams(link.slice(link.indexOf('?') + 1)).get('t') || 'Ohne Titel';
  const l: LinkView = { id: Math.random().toString(16).slice(2, 14), title, status: 'searching', step: 'NZBIndex wird durchsucht …', percent: null, sources: [], message: '', added: Date.now() };
  links = [...links, l];
  const steps = [
    () => { l.sources.push({ name: 'NZBIndex', text: 'antwortet mit HTTP 503', ok: false }); l.step = 'NZBKing wird durchsucht …'; },
    () => { l.sources.push({ name: 'NZBKing', text: 'nichts gefunden', ok: true }); l.step = 'Direktsuche in alt.binaries.test'; l.percent = 0; },
    () => { l.percent = 35; }, () => { l.percent = 80; },
    () => { l.percent = null; if (title.includes('fehlt')) { l.status = 'failed'; l.message = 'Keine NZB gefunden – NZBIndex: antwortet mit HTTP 503'; } else { l.status = 'done'; l.message = 'Direktsuche (vollständig, 12 Dateien)'; } },
  ];
  steps.forEach((f, i) => setTimeout(() => { f(); broadcast('nzblnk', { links }); }, 1200 * (i + 1)));
  broadcast('nzblnk', { links });
}
function log(level: LogEntry['level'], msg: string) {
  const e = { time: Date.now(), level, msg };
  logs.push(e); if (logs.length > 500) logs.shift();
  for (const c of sseClients) c.write(`event: log\ndata: ${JSON.stringify(e)}\n\n`);
}
log('info', 'NeoBinz Mock gestartet');
log('warn', 'Server news.example.com: langsame Antwort');
log('error', 'Artikel <abc@x> nicht gefunden');

function recompute() {
  const active = queue.find((j) => j.status === 'downloading');
  for (const j of queue) if (!active && !paused && j.status === 'queued' && j === queue.find((x) => x.status === 'queued')) j.status = 'downloading';
  const dl = queue.filter((j) => j.status === 'downloading');
  const speed = paused ? 0 : 12 * MB + Math.random() * 3 * MB;
  for (const j of dl) {
    const inc = paused ? 0 : (speed / dl.length);
    j.speedBps = Math.round(inc);
    j.doneBytes = Math.min(j.totalBytes, j.doneBytes + inc);
    let rest = j.doneBytes;
    for (const f of j.files) {
      f.doneBytes = Math.min(f.totalBytes, rest); rest = Math.max(0, rest - f.totalBytes);
      f.segmentsDone = Math.round((f.doneBytes / f.totalBytes) * f.segmentsTotal);
    }
    j.progress = j.doneBytes / j.totalBytes;
    j.etaSec = inc > 0 ? Math.round((j.totalBytes - j.doneBytes) / inc) : null;
    if (j.doneBytes >= j.totalBytes) {
      history.unshift({ id: `h${Date.now()}`, name: j.name, status: 'done', sizeBytes: j.totalBytes, completedAt: Date.now(), durationSec: 60, path: `C:\\Downloads\\NeoBinz\\${j.name}`, message: 'Erfolgreich', log: ['Fertig'] });
      log('info', `Fertig: ${j.name}`);
      queue = queue.filter((x) => x !== j);
    }
  }
  for (const j of queue) if (j.status !== 'downloading') { j.speedBps = 0; j.etaSec = null; }
}
function view(): StateView {
  const left = queue.reduce((a, j) => a + (j.totalBytes - j.doneBytes), 0);
  const speed = queue.reduce((a, j) => a + j.speedBps, 0);
  return {
    version: '0.3.0-mock', paused, speedBps: speed, speedLimitBps: config.speedLimitBps, queueBytesLeft: left,
    etaSec: speed > 0 ? Math.round(left / speed) : null, diskFreeBytes: 412 * 1024 * MB,
    queue, history,
    servers: config.servers.map((s) => ({ id: s.id, name: s.name, enabled: s.enabled, activeConnections: paused ? 0 : 8, errors: 0, lastError: null })),
    tools,
  };
}
setInterval(() => {
  recompute();
  const data = `event: state\ndata: ${JSON.stringify(view())}\n\n`;
  for (const c of sseClients) c.write(data);
}, 1000);

// ---------------------------------------------------------------- HTTP
function readBody(req: http.IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c)); req.on('end', () => resolve(Buffer.concat(chunks))); req.on('error', reject);
  });
}
function send(res: http.ServerResponse, code: number, data: unknown, headers: Record<string, string> = {}) {
  const body = typeof data === 'string' || Buffer.isBuffer(data) ? data : JSON.stringify(data);
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', ...headers });
  res.end(body);
}
const calls: string[] = [];

/** Gespieltes Update: „Jetzt suchen“ findet 0.3.1, „Jetzt aktualisieren“ tut so, als wäre es eingespielt. */
const update = { version: '0.3.0-mock', canInstall: process.env.MOCK_UPDATE !== 'notify', phase: 'idle', latest: null as string | null, ready: null as string | null, url: null as string | null, lastCheck: 0, error: null as string | null, updatedTo: null as string | null };
function setUpdate(change: Partial<typeof update>, ms = 0) { setTimeout(() => { Object.assign(update, change); broadcast('update', update); }, ms); }

async function handleApi(req: http.IncomingMessage, res: http.ServerResponse, url: URL) {
  const method = req.method || 'GET';
  const p = url.pathname;
  calls.push(`${method} ${p}`);
  if (p === '/api/events') {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
    res.write(`event: state\ndata: ${JSON.stringify(view())}\n\n`);
    sseClients.add(res); req.on('close', () => sseClients.delete(res));
    return;
  }
  // CSRF-Schutz wie im echten Server
  if (req.headers['x-neobinz'] !== '1') return send(res, 403, { error: 'Header X-NeoBinz fehlt' });
  const body = await readBody(req);
  const json = () => { try { return JSON.parse(body.toString('utf8') || '{}'); } catch { throw new Error('Ungültiges JSON'); } };
  const ok = () => send(res, 200, { ok: true });
  let m: RegExpMatchArray | null;

  if (method === 'GET' && p === '/api/state') return send(res, 200, view());
  if (method === 'GET' && p === '/api/stats') {
    // Beispieldaten: 14 Monate, der laufende zuerst
    const now = new Date();
    const gb = 1024 ** 3;
    const amounts = [38, 121, 96, 64, 0, 142, 88, 57, 73, 110, 45, 20, 66, 31];
    const months = amounts.map((a, i) => {
      const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
      return { month: `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`, bytes: Math.round(a * gb), done: Math.round(a / 4), failed: i % 5 === 1 ? 1 : 0 };
    }).filter((m) => m.bytes > 0);
    const total = months.reduce((t, m) => ({ bytes: t.bytes + m.bytes, done: t.done + m.done, failed: t.failed + m.failed }), { bytes: 0, done: 0, failed: 0 });
    return send(res, 200, { since: new Date(now.getFullYear() - 1, now.getMonth() - 1, 14).getTime(), total, months });
  }
  if (method === 'GET' && p === '/api/log') return send(res, 200, logs);
  if (method === 'GET' && p === '/api/config') return send(res, 200, config);
  if (method === 'PUT' && p === '/api/config') { const b = json(); config = { ...config, ...b, ui: { ...config.ui, ...b.ui } }; log('info', 'Konfiguration gespeichert'); return send(res, 200, config); }
  if (method === 'POST' && p === '/api/add') {
    const name = (url.searchParams.get('name') || 'unbenannt.nzb').replace(/\.nzb$/i, '');
    if (body.length === 0) return send(res, 400, { error: 'Leere Datei' });
    const id = `j${Date.now()}`;
    queue.push(mkJob(id, name, mkFiles(name.slice(0, 8), 2, 40 * MB), 'queued', null));
    log('info', `NZB hinzugefügt: ${name}`);
    return send(res, 200, { ids: [id] });
  }
  if (method === 'POST' && p === '/api/addurl') {
    const b = json(); if (!b.url) return send(res, 400, { error: 'URL fehlt' });
    const id = `j${Date.now()}`; queue.push(mkJob(id, b.name || 'Von URL', mkFiles('url', 2, 30 * MB), 'queued', null));
    return send(res, 200, { ids: [id] });
  }
  if (method === 'GET' && p === '/api/indexers/categories') return send(res, 200, [{ id: 4000, name: 'PC', subcategories: [{ id: 4050, name: 'Games' }, { id: 4020, name: 'ISO' }] }, { id: 2000, name: 'Movies', subcategories: [{ id: 2040, name: 'HD' }] }]);
  if (method === 'POST' && p === '/api/indexers/test') return send(res, 200, { ok: true, message: 'angemeldet als demo · API 3/1000 heute · Downloads 1/100 heute' });
  if (method === 'GET' && p === '/api/search') {
    const q = new URL(req.url ?? '/', 'http://x').searchParams.get('q') ?? '';
    const now = Date.now();
    const items = [
      { indexerId: 'tm', indexer: 'Mein Indexer', guid: 'a1', title: `${q.replace(/\s+/g, '.')}.2026.German.1080p.WEB.h264-GRP`, sizeBytes: 4.2 * 1024 ** 3, category: 'Movies > HD', categoryId: 2040, postedAt: now - 3 * 3600e3, grabs: 128, files: 60, comments: 2, password: 0, detailsUrl: 'https://indexer.example/details/a1', downloadUrl: null },
      { indexerId: 'tm', indexer: 'Mein Indexer', guid: 'a2', title: 'Ubuntu.Server.24.04.ISO-NEO', sizeBytes: 975 * MB, category: 'PC > ISO', categoryId: 4020, postedAt: now - 2 * 86400e3, grabs: 31, files: 12, comments: 0, password: 1, detailsUrl: null, downloadUrl: null },
      { indexerId: 'tm', indexer: 'Mein Indexer', guid: 'a3', title: 'Linux.Mint.22.ISO', sizeBytes: 2.9 * 1024 ** 3, category: 'PC > ISO', categoryId: 4020, postedAt: now - 400 * 86400e3, grabs: 902, files: 40, comments: 5, password: 2, detailsUrl: null, downloadUrl: null },
    ];
    return send(res, 200, { items, total: 3, errors: [] });
  }
  if (method === 'POST' && p === '/api/search/grab') { const b = json(); const id = `j${Date.now()}`; queue.push(mkJob(id, b.title, mkFiles('grab', 2, 40 * MB), b.paused ? 'paused' : 'queued', null)); return send(res, 200, { id }); }
  if (method === 'POST' && p === '/api/pause') { paused = true; return ok(); }
  if (method === 'POST' && p === '/api/resume') { paused = false; return ok(); }
  if (method === 'POST' && p === '/api/speedlimit') { config.speedLimitBps = Number(json().bps) || 0; return ok(); }
  if ((m = p.match(/^\/api\/jobs\/([^/]+)\/(pause|resume|move|nzb|ignore-space)$/))) {
    const j = queue.find((x) => x.id === m![1]); if (!j) return send(res, 404, { error: 'Job nicht gefunden' });
    if (m[2] === 'pause') { j.status = 'paused'; return ok(); }
    if (m[2] === 'resume') { j.status = 'queued'; return ok(); }
    if (m[2] === 'ignore-space') { j.spaceBlocked = false; j.spaceNote = null; return ok(); }
    if (m[2] === 'move') { queue = queue.filter((x) => x !== j); queue.splice(Math.max(0, Math.min(queue.length, Number(json().index))), 0, j); return ok(); }
    return send(res, 200, `<?xml version="1.0"?><nzb xmlns="http://www.newzbin.com/DTD/2003/nzb"></nzb>`, { 'Content-Type': 'application/x-nzb' });
  }
  if ((m = p.match(/^\/api\/jobs\/([^/]+)$/))) {
    const j = queue.find((x) => x.id === m![1]); if (!j) return send(res, 404, { error: 'Job nicht gefunden' });
    if (method === 'PATCH') { const b = json(); if (b.name) j.name = b.name; if ('password' in b) j.password = b.password || null; return ok(); }
    if (method === 'DELETE') { queue = queue.filter((x) => x !== j); return ok(); }
  }
  if ((m = p.match(/^\/api\/history\/([^/]+)\/retry$/)) && method === 'POST') {
    const h = history.find((x) => x.id === m![1]); if (!h) return send(res, 404, { error: 'Eintrag nicht gefunden' });
    history = history.filter((x) => x !== h); queue.push(mkJob(`j${Date.now()}`, h.name, mkFiles('retry', 2, 40 * MB), 'queued', null)); return ok();
  }
  if ((m = p.match(/^\/api\/history\/([^/]+)\/delete-files$/)) && method === 'POST') {
    const h = history.find((x) => x.id === m![1]); if (!h) return send(res, 404, { error: 'Eintrag nicht gefunden' });
    history = history.filter((x) => x !== h); return send(res, 200, { ok: true, message: `Dateien gelöscht: ${h.path}` });
  }
  if (method === 'POST' && p === '/api/history/clear') { history = []; return ok(); }
  if ((m = p.match(/^\/api\/history\/([^/]+)$/)) && method === 'DELETE') { history = history.filter((x) => x.id !== m![1]); return ok(); }
  if (method === 'POST' && p.startsWith('/api/settings/')) {
    const b: any = json() ?? {};
    try {
      if (p === '/api/settings/export') {
        const c: any = config;
        const keys: Record<string, string[]> = { folders: ['downloadDir', 'completeDir', 'watchDir', 'minFreeSpaceMB'], post: ['post', 'speedLimitBps'] };
        const settings = Object.fromEntries(b.sections.flatMap((s: string) => keys[s] ?? [s]).filter((k: string) => k in c).map((k: string) => [k, c[k]]));
        return send(res, 200, sealSettings({ sections: b.sections, secrets: !!b.secrets, settings }, b.password || '', 'mock'));
      }
      const o = openSettings(b.file, b.password || '');
      const s = o?.settings ?? {};
      if (p === '/api/settings/import-preview') {
        return send(res, 200, {
          encrypted: b.file.encrypted, needPassword: !o, app: b.file.app, exportedAt: b.file.exportedAt, sections: o?.sections ?? [], secrets: !!o?.secrets,
          counts: { servers: s.servers?.length ?? 0, indexers: s.indexers?.length ?? 0 }, warnings: s.post?.script ? [`Enthält ein Skript nach Abschluss: ${s.post.script}`] : [],
        });
      }
      if (p === '/api/settings/import') {
        if (!o) throw new Error('Die Datei ist verschlüsselt – bitte Passwort eingeben');
        config = { ...config, ...s };
        return send(res, 200, { ok: true, applied: b.sections, notes: b.sections.map((x: string) => `Bereich „${x}“ übernommen`), config });
      }
    } catch (e: any) { return send(res, 400, { error: e?.message ?? String(e) }); }
  }
  if (method === 'POST' && p === '/api/servers/test') {
    const s = json() as ServerConfig;
    await new Promise((r) => setTimeout(r, 600));
    return send(res, 200, s.host === 'news.example.com' ? { ok: true, message: 'Verbunden, Anmeldung erfolgreich', latencyMs: 48 } : { ok: false, message: `Host ${s.host} nicht erreichbar`, latencyMs: 0 });
  }
  if (method === 'POST' && p === '/api/tools/rescan') { tools = { ...tools, unrar: tools.unrar }; return send(res, 200, tools); }
  if (method === 'POST' && p === '/api/integration/nzb-handler') return send(res, 200, { message: '.nzb-Dateien werden jetzt mit NeoBinz geöffnet.' });
  if (method === 'GET' && p === '/api/nzblnk') return send(res, 200, { links });
  if (method === 'POST' && p === '/api/nzblnk') { startLink(String(json().link)); return send(res, 200, { id: links.at(-1)!.id }); }
  if (p.startsWith('/api/nzblnk/')) {
    const id = p.split('/')[3], l = links.find((x) => x.id === id);
    if (!l) return send(res, 404, { error: 'Suche nicht gefunden' });
    links = links.filter((x) => x !== l);
    if (method === 'POST') startLink(`nzblnk:?t=${encodeURIComponent(l.title)}`); else broadcast('nzblnk', { links });
    return send(res, 200, { ok: true });
  }
  if (method === 'GET' && p === '/api/update') return send(res, 200, update);
  if (method === 'POST' && p === '/api/update/seen') { update.updatedTo = null; return ok(); }
  if (method === 'POST' && p === '/api/update/check') {
    setUpdate({ phase: 'checking' }); setUpdate({ phase: 'downloading' }, 700);
    await new Promise((r) => setTimeout(r, 1500));
    Object.assign(update, { phase: 'idle', latest: '0.3.1', ready: update.canInstall ? '0.3.1' : null, url: 'https://github.com/Der-Daniel1980/NeoBinz/releases', lastCheck: Date.now() });
    broadcast('update', update);
    return send(res, 200, update);
  }
  if (method === 'POST' && p === '/api/update/install') {
    if (queue.some((j) => j.status === 'extracting')) return send(res, 409, { error: 'Es läuft noch ein Download oder eine Nachbearbeitung. Bitte warten oder alles pausieren.' });
    setUpdate({ phase: 'installing' });
    if (process.env.MOCK_UPDATE === 'fail') setUpdate({ phase: 'idle', latest: null, ready: null, url: null, error: 'Version 0.3.1 ließ sich nicht starten. NeoBinz ist zur vorigen Version zurückgekehrt.' }, 2500);
    else setUpdate({ phase: 'idle', latest: null, ready: null, url: null, updatedTo: '0.3.1', version: '0.3.1' }, 2500);
    return ok();
  }
  if (method === 'POST' && p === '/api/open-folder') return send(res, 200, { ok: true });
  if (method === 'GET' && p === '/api/_calls') return send(res, 200, calls);
  return send(res, 404, { error: `Unbekannter Endpunkt: ${method} ${p}` });
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url || '/', `http://${req.headers.host}`);
    if (url.pathname.startsWith('/api/')) return await handleApi(req, res, url);
    const rel = url.pathname === '/' ? 'index.html' : decodeURIComponent(url.pathname.slice(1));
    const file = path.join(UI_DIR, rel);
    if (!file.startsWith(UI_DIR)) return send(res, 403, { error: 'Verboten' });
    const data = await readFile(file).catch(() => null);
    if (!data) return send(res, 404, { error: 'Nicht gefunden' });
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-store' });
    res.end(data);
  } catch (e) {
    send(res, 500, { error: e instanceof Error ? e.message : String(e) });
  }
});
server.listen(PORT, '127.0.0.1', () => console.log(`NeoBinz UI-Mock: http://127.0.0.1:${PORT}`));
