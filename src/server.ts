// HTTP-Server: REST-API für die Oberfläche, Live-Events (SSE),
// SABnzbd-kompatible API (für NZB-Monkey u.a.) und statische UI-Dateien.
import { createServer, type IncomingMessage, type ServerResponse, type Server } from 'node:http';
import { promises as fs, existsSync } from 'node:fs';
import { join, extname, normalize, sep, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { timingSafeEqual } from 'node:crypto';
import type { Config } from './types.ts';
import type { Engine } from './engine.ts';
import { VERSION } from './engine.ts';
import { normalizeConfig, saveConfig, normalizeServer, normalizeIndexer } from './config.ts';
import { searchIndexers, fetchNzb, testIndexer, indexerCategories, IndexerError } from './indexer.ts';
import { testServer } from './nntp.ts';
import { registerNzbHandler, findNzbMonkeyConfig, configureNzbMonkey, bundledNzbMonkey } from './integration.ts';
import { importAltBinz } from './altbinz-import.ts';
import { mcpLaunchInfo } from './mcp.ts';
import { exportSettings, previewImport, applyImport } from './settings-transfer.ts';

const UI_DIR = fileURLToPath(new URL('../ui/', import.meta.url));
const MAX_BODY = 200 * 1024 * 1024;

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png',
  '.json': 'application/json', '.webmanifest': 'application/manifest+json', '.ico': 'image/x-icon',
};

/** Download-Links der letzten Suchergebnisse (begrenzt), damit Schlüssel nicht an die Oberfläche gehen. */
const grabLinks = new Map<string, string>();
function rememberGrabLink(key: string, link: string): void {
  grabLinks.delete(key);
  grabLinks.set(key, link);
  if (grabLinks.size > 5000) grabLinks.delete(grabLinks.keys().next().value!);
}

/** Passwörter und API-Schlüssel gehen nur maskiert an die Oberfläche; kommt die Maske zurück, bleibt der gespeicherte Wert. */
export const SECRET_MASK = '\u2022'.repeat(8);
function maskConfig(c: Config): Config {
  return {
    ...c,
    servers: c.servers.map((x) => ({ ...x, password: x.password ? SECRET_MASK : '' })),
    indexers: (c.indexers ?? []).map((x) => ({ ...x, apiKey: x.apiKey ? SECRET_MASK : '' })),
  };
}
function unmaskServer(x: any, cur: Config): any {
  if (x && x.password === SECRET_MASK) x.password = cur.servers.find((s) => s.id === x.id)?.password ?? '';
  return x;
}
function unmaskIndexer(x: any, cur: Config): any {
  if (x && x.apiKey === SECRET_MASK) x.apiKey = (cur.indexers ?? []).find((s) => s.id === x.id)?.apiKey ?? '';
  return x;
}

class HttpError extends Error {
  status: number;
  constructor(status: number, msg: string) { super(msg); this.status = status; }
}

export interface AppContext {
  engine: Engine;
  getConfig: () => Config;
  setConfig: (c: Config) => Promise<void>;
  launcher: { command: string; args: string[] };
  shutdown?: () => void;
}

/** Pfad einer Anfrage ohne Query und Fragment (für Protokolle). */
export function pathOnly(url: string | undefined): string {
  const u = url ?? '/';
  const cut = u.search(/[?#]/);
  return cut >= 0 ? u.slice(0, cut) : u;
}

export function startHttpServer(ctx: AppContext): Promise<Server> {
  const sseClients = new Set<ServerResponse>();
  const appWindows = new Set<ServerResponse>(); // nur App-Fenster (--app), keine normalen Browser-Tabs
  const { engine } = ctx;

  const broadcast = (event: string, data: unknown) => {
    const msg = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const c of sseClients) c.write(msg);
  };
  engine.on('tick', () => { if (sseClients.size) broadcast('state', engine.state()); });
  engine.on('log', (e) => broadcast('log', e));

  const server = createServer((req, res) => {
    handle(req, res).catch((e: any) => {
      const status = e instanceof HttpError ? e.status : (e?.status ?? 500);
      // nur Methode und Pfad, nie die Query (kann apikey, nzbkey, password oder fremde URLs enthalten)
      if (status >= 500) engine.log('error', `HTTP ${req.method} ${pathOnly(req.url)}: ${e?.message ?? e}`);
      if (!res.headersSent) sendJson(res, status, { error: String(e?.message ?? e) });
      else res.end();
    });
  });

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const cfg = ctx.getConfig();
    const url = new URL(req.url ?? '/', 'http://localhost');
    const method = req.method ?? 'GET';

    // DNS-Rebinding-Schutz: nur bekannte Hostnamen akzeptieren
    if (!hostAllowed(req.headers.host, cfg)) throw new HttpError(403, 'Unbekannter Host');

    // SABnzbd-kompatible API: /api?mode=...
    if (url.pathname === '/api' || url.pathname === '/sabnzbd/api') {
      return sabApi(req, res, url);
    }

    if (url.pathname.startsWith('/api/')) {
      // CSRF-Schutz: Webseiten können diesen Header nicht ohne CORS-Freigabe setzen
      if (url.pathname !== '/api/events' && url.pathname !== '/api/ping' && req.headers['x-neobinz'] !== '1') {
        throw new HttpError(403, 'Fehlender X-NeoBinz-Header');
      }
      return api(req, res, url, method);
    }

    if (method !== 'GET' && method !== 'HEAD') throw new HttpError(405, 'Methode nicht erlaubt');
    return serveStatic(res, url.pathname);
  }

  async function api(req: IncomingMessage, res: ServerResponse, url: URL, method: string): Promise<void> {
    const p = url.pathname;
    const parts = p.split('/').filter(Boolean); // ['api', ...]
    const route = `${method} /${parts.slice(1).map((x, i) => (parts[1] === 'jobs' || parts[1] === 'history') && i === 1 && x !== 'clear' ? ':id' : x).join('/')}`;
    const pid = parts[2] ? decodeURIComponent(parts[2]) : '';

    switch (route) {
      case 'GET /ping': return sendJson(res, 200, { app: 'neobinz', version: VERSION, windows: appWindows.size });
      case 'POST /focus': broadcast('focus', {}); return sendJson(res, 200, { ok: true, windows: appWindows.size });
      case 'GET /state': return sendJson(res, 200, engine.state());
      case 'GET /stats': return sendJson(res, 200, engine.getStats());
      case 'GET /events': {
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
        res.write(`retry: 2000\nevent: state\ndata: ${JSON.stringify(engine.state())}\n\n`);
        sseClients.add(res);
        if (url.searchParams.get('app') === '1') appWindows.add(res);
        const ka = setInterval(() => res.write(': ping\n\n'), 20_000);
        req.on('close', () => { clearInterval(ka); sseClients.delete(res); appWindows.delete(res); });
        return;
      }
      case 'POST /add': {
        const body = await readBody(req);
        const name = url.searchParams.get('name') || 'upload.nzb';
        const ids = await addAny(body, name, url.searchParams.get('password'));
        return sendJson(res, 200, { ids });
      }
      case 'POST /addurl': {
        const b = await readJson(req);
        if (!b?.url) throw new HttpError(400, 'url fehlt');
        const jid = await engine.addUrl(String(b.url), b.name ? String(b.name) : undefined);
        return sendJson(res, 200, { ids: [jid] });
      }
      case 'POST /pause': engine.setPaused(true); return ok(res);
      case 'POST /resume': engine.setPaused(false); return ok(res);
      case 'POST /speedlimit': {
        const b = await readJson(req);
        const bps = Number(b?.bps);
        if (!Number.isFinite(bps) || bps < 0) throw new HttpError(400, 'Ungültiger Wert');
        engine.setSpeedLimit(bps);
        await ctx.setConfig({ ...ctx.getConfig(), speedLimitBps: Math.round(bps) });
        return ok(res);
      }
      case 'POST /jobs/:id/pause': engine.pauseJob(pid, true); return ok(res);
      case 'POST /jobs/:id/resume': engine.pauseJob(pid, false); return ok(res);
      case 'POST /jobs/:id/ignore-space': engine.ignoreSpace(pid); return ok(res);
      case 'POST /jobs/:id/move': {
        const b = await readJson(req);
        engine.moveJob(pid, Number(b?.index ?? 0));
        return ok(res);
      }
      case 'PATCH /jobs/:id': {
        engine.updateJob(pid, (await readJson(req)) ?? {});
        return ok(res);
      }
      case 'DELETE /jobs/:id': {
        await engine.deleteJob(pid, url.searchParams.get('files') === '1');
        return ok(res);
      }
      case 'GET /jobs/:id/nzb': {
        const { name, xml } = engine.exportNzb(pid);
        res.writeHead(200, {
          'Content-Type': 'application/x-nzb',
          'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(name)}`,
        });
        res.end(xml);
        return;
      }
      case 'POST /history/:id/retry': { await engine.retryHistory(pid); return ok(res); }
      case 'DELETE /history/:id': engine.deleteHistory(pid); return ok(res);
      case 'POST /history/:id/delete-files': return sendJson(res, 200, { ok: true, message: await engine.deleteHistoryFiles(pid) });
      case 'POST /history/clear': engine.deleteHistory(null); return ok(res);
      case 'GET /config': return sendJson(res, 200, maskConfig(ctx.getConfig()));
      case 'PUT /config': {
        const b = await readJson(req);
        const cur = ctx.getConfig();
        if (Array.isArray(b?.servers)) b.servers.forEach((x: any) => unmaskServer(x, cur));
        if (Array.isArray(b?.indexers)) b.indexers.forEach((x: any) => unmaskIndexer(x, cur));
        const next = normalizeConfig(b, cur);
        await ctx.setConfig(next);
        return sendJson(res, 200, maskConfig(next));
      }
      case 'POST /settings/export': {
        const b = (await readJson(req)) ?? {};
        return sendJson(res, 200, await exportSettings(ctx.getConfig(), { sections: b.sections, secrets: !!b.secrets, password: typeof b.password === 'string' ? b.password : '', app: VERSION, stats: engine.stats }));
      }
      case 'POST /settings/import-preview': {
        const b = (await readJson(req)) ?? {};
        return sendJson(res, 200, await previewImport(b.file, typeof b.password === 'string' ? b.password : ''));
      }
      case 'POST /settings/import': {
        const b = (await readJson(req)) ?? {};
        const r = await applyImport(ctx.getConfig(), b.file, typeof b.password === 'string' ? b.password : '', b.sections);
        await ctx.setConfig(r.config);
        if (r.stats) engine.importStats(r.stats);
        engine.log('info', `Einstellungen importiert: ${r.applied.join(', ')}`);
        return sendJson(res, 200, { ok: true, applied: r.applied, notes: r.notes, config: maskConfig(r.config) });
      }
      case 'POST /servers/test': {
        const s = normalizeServer(unmaskServer((await readJson(req)) ?? {}, ctx.getConfig()));
        if (!s.host) throw new HttpError(400, 'Host fehlt');
        const r = await testServer({ host: s.host, port: s.port, ssl: s.ssl, rejectUnauthorized: s.rejectUnauthorized, username: s.username, password: s.password, timeoutMs: 15_000 });
        return sendJson(res, 200, r);
      }
      case 'GET /search': {
        const q = (url.searchParams.get('q') ?? '').trim();
        if (!q) throw new HttpError(400, 'Suchbegriff fehlt');
        const int = (k: string, max: number) => { const n = Number(url.searchParams.get(k)); return Number.isFinite(n) && n > 0 ? Math.min(max, Math.floor(n)) : undefined; };
        const cat = (url.searchParams.get('cat') ?? '').replace(/[^0-9,]/g, '') || undefined;
        try {
          const result = await searchIndexers(ctx.getConfig().indexers ?? [], {
            q: q.slice(0, 300), cat, limit: int('limit', 500) ?? 100, offset: int('offset', 100_000), sort: url.searchParams.get('sort') ?? undefined, maxage: int('maxage', 100_000),
          }, url.searchParams.get('ix') || undefined);
          // Download-Links (enthalten bei Newznab meist den API-Schlüssel) bleiben im Dienst
          for (const it of result.items) {
            if (it.downloadUrl) rememberGrabLink(`${it.indexerId}|${it.guid}`, it.downloadUrl);
            it.downloadUrl = null;
          }
          return sendJson(res, 200, result);
        } catch (e) {
          if (e instanceof IndexerError) throw new HttpError(e.status === 400 ? 400 : 502, e.message);
          throw e;
        }
      }
      case 'POST /search/grab': {
        const b = (await readJson(req)) ?? {};
        const ix = (ctx.getConfig().indexers ?? []).find((x) => x.id === b.indexerId);
        if (!ix) throw new HttpError(404, 'Indexer nicht gefunden');
        if (typeof b.guid !== 'string' || !b.guid) throw new HttpError(400, 'Release fehlt');
        let xml: string;
        try { xml = await fetchNzb(ix, b.guid, grabLinks.get(`${ix.id}|${b.guid}`) ?? null); }
        catch (e: any) { throw new HttpError(502, e?.message ?? String(e)); }
        const title = typeof b.title === 'string' && b.title.trim() ? b.title.trim().slice(0, 250) : b.guid;
        let id: string;
        try { id = await engine.addNzb(xml, `${title}.nzb`, { name: title, paused: b.paused === true }); }
        catch (e: any) { throw new HttpError(502, `NZB vom Indexer unbrauchbar: ${e?.message ?? e}`); }
        engine.log('info', `Von ${ix.name} geladen: ${title}`);
        return sendJson(res, 200, { id });
      }
      case 'POST /indexers/test': return sendJson(res, 200, await testIndexer(normalizeIndexer(unmaskIndexer((await readJson(req)) ?? {}, ctx.getConfig()))));
      case 'GET /indexers/categories': {
        const ix = (ctx.getConfig().indexers ?? []).find((x) => x.id === url.searchParams.get('ix')) ?? (ctx.getConfig().indexers ?? []).find((x) => x.enabled);
        if (!ix) return sendJson(res, 200, []);
        try { return sendJson(res, 200, await indexerCategories(ix)); }
        catch (e: any) { throw new HttpError(502, e?.message ?? String(e)); }
      }
      case 'GET /log': return sendJson(res, 200, engine.logs);
      case 'POST /shutdown': {
        if (!ctx.shutdown) throw new HttpError(501, 'Beenden nicht verfügbar');
        ok(res);
        broadcast('bye', {}); // offene Fenster schließen sich selbst (z. B. beim Update durch den Installer)
        setTimeout(() => ctx.shutdown!(), 200);
        return;
      }
      case 'POST /tools/rescan': return sendJson(res, 200, await engine.rescanTools());
      case 'POST /integration/nzb-handler': {
        const message = await registerNzbHandler(ctx.launcher);
        engine.log('info', message);
        return sendJson(res, 200, { message });
      }
      case 'POST /import/altbinz': {
        const r = await importAltBinz(ctx.getConfig());
        if (r.found) {
          await ctx.setConfig(r.config);
          for (const l of r.summary) engine.log('info', `Alt.Binz-Import: ${l}`);
        }
        return sendJson(res, r.found ? 200 : 404, r.found ? { summary: r.summary } : { error: r.summary[0] });
      }
      case 'GET /integration/mcp': return sendJson(res, 200, mcpLaunchInfo(join(UI_DIR, '..')));
      case 'GET /integration/nzbmonkey': {
        const b = bundledNzbMonkey(join(UI_DIR, '..', '..'));
        const bundled = !!b && existsSync(b.exe);
        return sendJson(res, 200, { configPath: bundled ? b!.config : await findNzbMonkeyConfig(), bundled });
      }
      case 'POST /integration/nzbmonkey': {
        const b = await readJson(req);
        const path = String(b?.configPath ?? '').trim() || (await findNzbMonkeyConfig());
        if (!path) throw new HttpError(400, 'Keine NZB-Monkey-Konfiguration gefunden – bitte Pfad angeben');
        const c = ctx.getConfig();
        const host = c.ui.host === '0.0.0.0' || c.ui.host === '::' ? '127.0.0.1' : c.ui.host;
        const message = await configureNzbMonkey(path, { host, port: c.ui.port, apiKey: c.ui.apiKey });
        engine.log('info', message);
        return sendJson(res, 200, { message });
      }
      case 'POST /open-folder': {
        const b = await readJson(req);
        const path = String(b?.path ?? '');
        const c = ctx.getConfig();
        // Nur Ordner unterhalb der konfigurierten Download-Ordner öffnen
        if (!isInside(path, c.completeDir) && !isInside(path, c.downloadDir)) throw new HttpError(400, 'Ordner liegt außerhalb der Download-Ordner');
        openInFileManager(path);
        return ok(res);
      }
      default:
        throw new HttpError(404, 'Unbekannter API-Pfad');
    }
  }

  async function addAny(body: Buffer, name: string, password: string | null): Promise<string[]> {
    const text = body.toString('utf8');
    if (!/<nzb[\s>]/i.test(text)) throw new HttpError(400, `${name}: keine gültige NZB-Datei`);
    return [await engine.addNzb(text, name, { password })];
  }

  // ------------------------------------------------------------ SABnzbd-API
  async function sabApi(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    const cfg = ctx.getConfig();
    let fields = new Map<string, string>();
    let files: Array<{ field: string; filename: string; data: Buffer }> = [];
    if (req.method === 'POST') {
      const ct = req.headers['content-type'] ?? '';
      const body = await readBody(req);
      if (ct.startsWith('multipart/form-data')) {
        const m = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(ct);
        if (!m) throw new HttpError(400, 'multipart ohne boundary');
        const parsed = parseMultipart(body, m[1] ?? m[2]);
        fields = parsed.fields;
        files = parsed.files;
      } else if (ct.startsWith('application/x-www-form-urlencoded')) {
        for (const [k, v] of new URLSearchParams(body.toString('utf8'))) fields.set(k, v);
      }
    }
    const param = (k: string) => url.searchParams.get(k) ?? fields.get(k) ?? null;
    const mode = param('mode');
    const output = (param('output') ?? 'json').toLowerCase();
    const send = (obj: any) => {
      if (output === 'text') { res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' }); res.end(String(obj.version ?? (obj.status ? 'ok' : obj.error ?? ''))); }
      else sendJson(res, 200, obj);
    };
    if (mode === 'version') return send({ version: '4.3.0' });
    const key = param('apikey') ?? param('nzbkey') ?? '';
    if (!safeEqual(key, cfg.ui.apiKey)) { sendJson(res, 403, { status: false, error: 'API Key Incorrect' }); return; }
    const opts = (fname: string) => ({
      password: param('password') || null,
      category: param('cat') && param('cat') !== '*' && param('cat') !== 'Default' ? param('cat') : null,
      name: param('nzbname')?.replace(/\.nzb$/i, '') || null,
      paused: param('priority') === '-2',
      fname,
    });
    switch (mode) {
      case 'addfile': {
        const f = files.find((x) => x.field === 'name' || x.field === 'nzbfile') ?? files[0];
        if (!f) return send({ status: false, error: 'Keine Datei übergeben' });
        let data = f.data;
        let fname = f.filename || 'upload.nzb';
        if (data[0] === 0x50 && data[1] === 0x4b) {
          return send({ status: false, error: 'ZIP-komprimierte NZBs werden nicht unterstützt – bitte compression = "none" einstellen' });
        }
        const o = opts(fname);
        const text = data.toString('utf8');
        if (!/<nzb[\s>]/i.test(text)) return send({ status: false, error: 'Keine gültige NZB' });
        const jid = await engine.addNzb(text, fname, o);
        return send({ status: true, nzo_ids: [`SABnzbd_nzo_${jid}`] });
      }
      case 'addurl': {
        const u = param('name');
        if (!u) return send({ status: false, error: 'URL fehlt' });
        const jid = await engine.addUrl(u, param('nzbname') ?? undefined);
        return send({ status: true, nzo_ids: [`SABnzbd_nzo_${jid}`] });
      }
      case 'get_cats': return send({ categories: ['*'] });
      case 'queue': {
        const st = engine.state();
        return send({
          queue: {
            status: st.paused ? 'Paused' : st.queue.length ? 'Downloading' : 'Idle',
            paused: st.paused,
            kbpersec: (st.speedBps / 1024).toFixed(2),
            mbleft: (st.queueBytesLeft / 1048576).toFixed(2),
            noofslots: st.queue.length,
            slots: st.queue.map((j, i) => ({
              index: i, nzo_id: `SABnzbd_nzo_${j.id}`, filename: j.name, status: j.status,
              mb: (j.totalBytes / 1048576).toFixed(2), mbleft: ((j.totalBytes - j.doneBytes) / 1048576).toFixed(2),
              percentage: String(Math.round(j.progress * 100)),
            })),
          },
        });
      }
      case 'pause': engine.setPaused(true); return send({ status: true });
      case 'resume': engine.setPaused(false); return send({ status: true });
      default: return send({ status: false, error: 'not implemented' });
    }
  }

  // ------------------------------------------------------------ Statisch
  async function serveStatic(res: ServerResponse, pathname: string): Promise<void> {
    let rel = decodeURIComponent(pathname);
    if (rel === '/' || rel === '') rel = '/index.html';
    const full = normalize(join(UI_DIR, rel));
    if (!full.startsWith(normalize(UI_DIR))) throw new HttpError(403, 'Verboten');
    let data: Buffer;
    try { data = await fs.readFile(full); } catch { throw new HttpError(404, 'Nicht gefunden'); }
    res.writeHead(200, {
      'Content-Type': MIME[extname(full).toLowerCase()] ?? 'application/octet-stream',
      'Cache-Control': 'no-cache',
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'",
      'X-Frame-Options': 'DENY',
    });
    res.end(data);
  }

  return new Promise((resolveP, reject) => {
    const cfg = ctx.getConfig();
    server.once('error', reject);
    server.listen(cfg.ui.port, cfg.ui.host, () => {
      server.off('error', reject);
      resolveP(server);
    });
  });
}

// ------------------------------------------------------------ Hilfsfunktionen
function sendJson(res: ServerResponse, status: number, obj: unknown): void {
  const body = JSON.stringify(obj);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(body);
}

function ok(res: ServerResponse): void { sendJson(res, 200, { ok: true }); }

function readBody(req: IncomingMessage): Promise<Buffer> {
  return new Promise((resolveP, reject) => {
    const chunks: Buffer[] = [];
    let n = 0;
    req.on('data', (c: Buffer) => {
      n += c.length;
      if (n > MAX_BODY) { reject(new HttpError(413, 'Anfrage zu groß')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolveP(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

async function readJson(req: IncomingMessage): Promise<any> {
  const b = await readBody(req);
  if (!b.length) return null;
  try { return JSON.parse(b.toString('utf8')); } catch { throw new HttpError(400, 'Ungültiges JSON'); }
}

export function parseMultipart(body: Buffer, boundary: string): { fields: Map<string, string>; files: Array<{ field: string; filename: string; data: Buffer }> } {
  const fields = new Map<string, string>();
  const files: Array<{ field: string; filename: string; data: Buffer }> = [];
  const delim = Buffer.from(`--${boundary}`);
  let pos = body.indexOf(delim);
  while (pos >= 0) {
    let start = pos + delim.length;
    if (body[start] === 0x2d && body[start + 1] === 0x2d) break; // Ende "--"
    if (body[start] === 0x0d) start += 2;
    const next = body.indexOf(delim, start);
    if (next < 0) break;
    const part = body.subarray(start, next - 2); // CRLF vor dem Delimiter
    const hEnd = part.indexOf('\r\n\r\n');
    if (hEnd >= 0) {
      const headers = part.subarray(0, hEnd).toString('utf8');
      const data = part.subarray(hEnd + 4);
      const name = /name="([^"]*)"/i.exec(headers)?.[1] ?? '';
      const fn = /filename\*?="?([^";\r\n]*)"?/i.exec(headers)?.[1];
      if (fn !== undefined) files.push({ field: name, filename: fn, data: Buffer.from(data) });
      else fields.set(name, data.toString('utf8'));
    }
    pos = next;
  }
  return { fields, files };
}

function hostAllowed(host: string | undefined, cfg: Config): boolean {
  if (!host) return false;
  const h = host.replace(/:\d+$/, '').replace(/^\[|\]$/g, '').toLowerCase();
  if (h === 'localhost' || h === '127.0.0.1' || h === '::1' || h.endsWith('.localhost')) return true;
  if (cfg.ui.host !== '127.0.0.1' && cfg.ui.host !== 'localhost') {
    // Bei Freigabe im Netzwerk: IP-Adressen und den Rechnernamen erlauben
    return /^[\d.]+$/.test(h) || /^[0-9a-f:]+$/.test(h) || !h.includes('.') || h === cfg.ui.host.toLowerCase();
  }
  return false;
}

function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a), y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

function isInside(p: string, dir: string): boolean {
  if (!p || !dir) return false;
  const rp = resolve(p), rd = resolve(dir);
  const a = process.platform === 'win32' ? rp.toLowerCase() : rp;
  const b = process.platform === 'win32' ? rd.toLowerCase() : rd;
  return a === b || a.startsWith(b.endsWith(sep) ? b : b + sep);
}

export function openInFileManager(path: string): void {
  const cmd = process.platform === 'win32' ? 'explorer.exe' : process.platform === 'darwin' ? 'open' : 'xdg-open';
  try {
    spawn(cmd, [path], { detached: true, stdio: 'ignore', shell: false }).unref();
  } catch { /* ignorieren */ }
}
