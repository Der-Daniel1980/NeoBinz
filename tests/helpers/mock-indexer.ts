// Schein-Indexer: REST-API v1 und Newznab auf eigenen Ports, dazu ein „CDN“ (andere Herkunft) für die NZB-Dateien.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

export interface Seen { url: string; key: string | undefined }
interface Site { url: string; seen: Seen[] }

export interface MockIndexer {
  rest: Site; newznab: Site; cdn: Site;
  /** Schlüssel, den die REST-API gerade annimmt. */
  key: string;
  close(): Promise<void>;
}

const json = (res: ServerResponse, code: number, body: unknown) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };

/**
 * Treffer REST: g1 „Linux.Mint.22.x64-GRP“ (Passwort 0), g2 „Geschuetzt.Release-GRP“ (Passwort 1, NZB fehlt).
 * Treffer Newznab: nz1 „Newznab.Release-GRP“, der Link in der Antwort enthält den API-Schlüssel.
 */
export async function startMockIndexer(nzbXml: string, key: string, nzKey: string): Promise<MockIndexer> {
  const servers: Server[] = [];
  const listen = (handler: (u: URL, req: IncomingMessage, res: ServerResponse) => void): Promise<Site> => {
    const seen: Seen[] = [];
    const s = createServer((req, res) => {
      seen.push({ url: req.url ?? '', key: req.headers['x-api-key'] as string | undefined });
      handler(new URL(req.url ?? '/', 'http://x'), req, res);
    });
    servers.push(s);
    return new Promise((r) => s.listen(0, '127.0.0.1', () => r({ url: `http://127.0.0.1:${(s.address() as AddressInfo).port}`, seen })));
  };
  const nzb = (res: ServerResponse) => { res.writeHead(200, { 'Content-Type': 'application/x-nzb' }); res.end(nzbXml); };

  const cdn = await listen((_u, _req, res) => nzb(res));
  const rest = await listen((u, req, res) => {
    if (u.pathname === '/api/v1/caps') return json(res, 200, { categories: [{ id: 4000, name: 'PC', subcategories: [{ id: 4050, name: 'Games' }] }] });
    if (req.headers['x-api-key'] !== me.key) return json(res, 401, { error: { status: 401, code: 'unauthorized', message: 'Invalid API key.' } });
    if (u.pathname === '/api/v1/search') {
      const cat = { id: 4020, name: 'PC > ISO' };
      return json(res, 200, {
        pagination: { limit: 100, offset: 0, total: 2 },
        items: [
          { guid: 'g1', title: 'Linux.Mint.22.x64-GRP', category: cat, size: 2_900_000_000, files: 40, grabs: 12, comments: 1, password: 0, posted_at: '2026-12-02T10:00:00Z', links: { download: 'x' } },
          { guid: 'g2', title: 'Geschuetzt.Release-GRP', category: cat, size: 100, files: 1, comments: 0, password: 1, posted_at: '2026-12-01T10:00:00Z', links: {} },
        ],
      });
    }
    if (u.pathname === '/api/v1/user') return json(res, 200, { user: { username: 'tester' }, limits: { api_current: 3, api_max: 1000, download_current: 1, download_max: 100 } });
    if (u.pathname === '/api/v1/releases/g1/download') { res.writeHead(302, { Location: `${cdn.url}/nzb/g1.nzb?token=einmalig` }); res.end(); return; }
    json(res, 404, { error: { status: 404, code: 'not_found', message: 'Resource not found.' } });
  });
  const newznab: Site = await listen((u, _req, res) => {
    if (u.pathname === '/api' && u.searchParams.get('t') === 'search') {
      res.writeHead(200, { 'Content-Type': 'application/rss+xml' });
      res.end(`<rss><channel><item><title>Newznab.Release-GRP</title><guid>nz1</guid><link>${newznab.url}/dl/nz1?apikey=${nzKey}</link><newznab:attr name="size" value="999"/></item></channel></rss>`);
      return;
    }
    if (u.pathname === '/dl/nz1') return nzb(res);
    res.writeHead(404); res.end();
  });
  const me: MockIndexer = {
    rest, newznab, cdn, key,
    close: async () => { for (const s of servers) { s.closeAllConnections(); await new Promise<void>((r) => s.close(() => r())); } },
  };
  return me;
}
