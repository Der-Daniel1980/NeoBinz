// Indexer-Suche: Treasure-Maps (REST-API v1) und allgemeine Newznab-Indexer (wie bei Radarr/Sonarr).
// Der API-Schlüssel verlässt NeoBinz nur in Richtung des eingetragenen Indexers.

import type { IndexerConfig } from './types.ts';

export interface SearchItem {
  indexerId: string;
  indexer: string;
  guid: string;
  title: string;
  sizeBytes: number;
  category: string | null;
  categoryId: number | null;
  postedAt: number | null;   // ms
  grabs: number | null;
  files: number | null;
  comments: number | null;
  password: 0 | 1 | 2 | null; // 0 = keins, 1 = evtl., 2 = ja
  detailsUrl: string | null;
  downloadUrl: string | null; // nur Newznab (enthält dort meist den Schlüssel – wird nie an die Oberfläche gegeben)
}

export interface SearchQuery {
  q: string;
  cat?: string;      // Kategorie-IDs, kommagetrennt
  limit?: number;
  offset?: number;
  sort?: string;
  maxage?: number;
}

export interface SearchResult {
  items: SearchItem[];
  total: number;
  errors: Array<{ indexerId: string; indexer: string; message: string }>;
}

export interface Category { id: number; name: string; subcategories: Array<{ id: number; name: string }> }

export class IndexerError extends Error {
  status: number;
  retryAfter: number | null;
  constructor(message: string, status = 0, retryAfter: number | null = null) {
    super(message);
    this.status = status;
    this.retryAfter = retryAfter;
  }
}

const UA = 'NeoBinz/0.1 (+Usenet-Downloader)';
const TIMEOUT = 25_000;
const SORTS = new Set(['posted_desc', 'posted_asc', 'size_desc', 'size_asc', 'name_asc', 'name_desc', 'cat_asc', 'stats_desc', 'files_desc']);

// ---------------------------------------------------------------- Hilfen

function trimSlash(u: string): string { return u.trim().replace(/\/+$/, ''); }

/** Basis-URL der Treasure-Maps-REST-API, egal ob „https://treasure-maps.com“ oder „…/api/v1“ eingetragen ist. */
export function tmBase(url: string): string {
  const u = trimSlash(url || 'https://treasure-maps.com');
  if (/\/api\/v\d+$/i.test(u)) return u;
  return `${u.replace(/\/api$/i, '')}/api/v1`;
}

/** Newznab-Endpunkt: „https://indexer.example“ → „https://indexer.example/api“. */
export function nzBase(url: string): string {
  const u = trimSlash(url);
  return /\/api$/i.test(u) ? u : `${u}/api`;
}

function sameOrigin(a: string, b: string): boolean {
  try { return new URL(a).origin === new URL(b).origin; } catch { return false; }
}

/** Fehlermeldungen ohne API-Schlüssel (falls ein Server ihn in die Meldung schreibt). */
function scrub(msg: string, key: string): string {
  let m = String(msg ?? '');
  if (key && key.length >= 4) m = m.split(key).join('***');
  return m.slice(0, 300);
}

async function request(url: string, headers: Record<string, string>, redirect: RequestRedirect = 'follow'): Promise<Response> {
  try {
    return await fetch(url, { headers: { 'User-Agent': UA, ...headers }, redirect, signal: AbortSignal.timeout(TIMEOUT) });
  } catch (e: any) {
    const why = e?.name === 'TimeoutError' ? 'Zeitüberschreitung' : (e?.cause?.code || e?.message || 'Netzwerkfehler');
    throw new IndexerError(`Indexer nicht erreichbar (${why})`);
  }
}

/** Anfrage mit API-Schlüssel im Header: Weiterleitungen werden selbst verfolgt, der Schlüssel geht nur an die Herkunft des Indexers. */
async function keyedRequest(url: string, base: string, key: string, accept: string): Promise<Response> {
  let u = url;
  for (let hop = 0; hop < 6; hop++) {
    const headers: Record<string, string> = { Accept: accept };
    if (sameOrigin(u, base)) headers['X-API-Key'] = key;
    const res = await request(u, headers, 'manual');
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get('location');
      if (!loc) throw new IndexerError('Weiterleitung ohne Ziel');
      u = new URL(loc, u).toString();
      continue;
    }
    return res;
  }
  throw new IndexerError('Zu viele Weiterleitungen');
}

async function tmError(res: Response, key: string): Promise<IndexerError> {
  let msg = '', retry: number | null = null;
  try {
    const j: any = await res.json();
    msg = j?.error?.message ?? '';
    retry = Number.isFinite(j?.error?.retry_after) ? j.error.retry_after : null;
  } catch { /* kein JSON */ }
  if (retry === null) { const h = Number(res.headers.get('retry-after')); if (Number.isFinite(h) && h > 0) retry = h; }
  if (res.status === 401) return new IndexerError('API-Schlüssel ungültig oder fehlt', 401);
  if (res.status === 429) return new IndexerError(`Abfragelimit erreicht${retry ? ` – erneut in ${retry} s` : ''}${msg ? ` (${scrub(msg, key)})` : ''}`, 429, retry);
  return new IndexerError(`Indexer-Fehler ${res.status}${msg ? `: ${scrub(msg, key)}` : ''}`, res.status);
}

const num = (v: unknown): number | null => { const n = Number(v); return v === null || v === undefined || v === '' || !Number.isFinite(n) ? null : n; };
const ts = (v: unknown): number | null => { if (!v) return null; const t = Date.parse(String(v)); return Number.isFinite(t) ? t : null; };

// ---------------------------------------------------------------- Treasure-Maps

export function mapTmItem(ix: IndexerConfig, r: any): SearchItem | null {
  if (!r || typeof r.guid !== 'string' || !r.guid || typeof r.title !== 'string') return null;
  const pw = num(r.password);
  return {
    indexerId: ix.id, indexer: ix.name || 'Treasure-Maps',
    guid: r.guid, title: r.title,
    sizeBytes: num(r.size) ?? 0,
    category: typeof r.category?.name === 'string' ? r.category.name : null,
    categoryId: num(r.category?.id),
    postedAt: ts(r.posted_at) ?? ts(r.usenet_at),
    grabs: num(r.grabs), files: num(r.files), comments: num(r.comments),
    password: pw === 0 || pw === 1 || pw === 2 ? pw : null,
    detailsUrl: typeof r.links?.details === 'string' ? r.links.details : null,
    downloadUrl: null,
  };
}

async function tmSearch(ix: IndexerConfig, q: SearchQuery): Promise<{ items: SearchItem[]; total: number }> {
  const p = new URLSearchParams({ q: q.q });
  if (q.cat) p.set('cat', q.cat);
  p.set('limit', String(q.limit ?? 100));
  if (q.offset) p.set('offset', String(q.offset));
  if (q.sort && SORTS.has(q.sort)) p.set('sort', q.sort);
  if (q.maxage) p.set('maxage', String(q.maxage));
  const res = await keyedRequest(`${tmBase(ix.url)}/search?${p}`, tmBase(ix.url), ix.apiKey, 'application/json');
  if (!res.ok) throw await tmError(res, ix.apiKey);
  const j: any = await res.json().catch(() => { throw new IndexerError('Antwort des Indexers ist kein JSON'); });
  const items = (Array.isArray(j?.items) ? j.items : []).map((r: any) => mapTmItem(ix, r)).filter(Boolean) as SearchItem[];
  return { items, total: num(j?.pagination?.total) ?? items.length };
}

/** NZB über /releases/{guid}/download holen. Der Schlüssel geht nur an den Indexer selbst, nicht an Weiterleitungsziele anderer Domains. */
async function tmNzb(ix: IndexerConfig, guid: string): Promise<string> {
  const base = tmBase(ix.url);
  const res = await keyedRequest(`${base}/releases/${encodeURIComponent(guid)}/download`, base, ix.apiKey, 'application/x-nzb, application/xml, */*');
  if (!res.ok) throw await tmError(res, ix.apiKey);
  return checkNzb(await res.text());
}

async function tmTest(ix: IndexerConfig): Promise<{ ok: true; message: string }> {
  const res = await keyedRequest(`${tmBase(ix.url)}/user`, tmBase(ix.url), ix.apiKey, 'application/json');
  if (!res.ok) throw await tmError(res, ix.apiKey);
  const j: any = await res.json().catch(() => ({}));
  const u = j?.user ?? {}, l = j?.limits ?? {};
  const parts = [u.username ? `angemeldet als ${u.username}` : 'Schlüssel gültig'];
  if (num(l.api_max)) parts.push(`API ${l.api_current ?? 0}/${l.api_max} heute`);
  if (num(l.download_max)) parts.push(`Downloads ${l.download_current ?? 0}/${l.download_max} heute`);
  return { ok: true, message: parts.join(' · ') };
}

async function tmCaps(ix: IndexerConfig): Promise<Category[]> {
  const res = await request(`${tmBase(ix.url)}/caps`, { Accept: 'application/json' });
  if (!res.ok) throw await tmError(res, ix.apiKey);
  const j: any = await res.json();
  return (Array.isArray(j?.categories) ? j.categories : []).map((c: any) => ({
    id: Number(c.id), name: String(c.name ?? c.id),
    subcategories: (Array.isArray(c.subcategories) ? c.subcategories : []).map((s: any) => ({ id: Number(s.id), name: String(s.name ?? s.id) })),
  })).filter((c: Category) => Number.isFinite(c.id));
}

// ---------------------------------------------------------------- Newznab (XML)

function cp(n: number): string { return Number.isInteger(n) && n >= 0 && n <= 0x10ffff ? String.fromCodePoint(n) : '\ufffd'; }
function decodeEntities(s: string): string {
  return s.replace(/&#x([0-9a-f]+);/gi, (_, h) => cp(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => cp(Number(d)))
    .replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
}
/** Entities außerhalb von CDATA dekodieren, CDATA-Inhalt unverändert übernehmen. */
function decodeXml(s: string): string {
  let out = '', last = 0;
  for (const m of s.matchAll(/<!\[CDATA\[([\s\S]*?)\]\]>/g)) {
    out += decodeEntities(s.slice(last, m.index)) + m[1];
    last = m.index! + m[0].length;
  }
  return out + decodeEntities(s.slice(last));
}
function tag(block: string, name: string): string | null {
  const m = new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`, 'i').exec(block);
  return m ? decodeXml(m[1]).trim() : null;
}
function attrOf(el: string, name: string): string | null {
  const m = new RegExp(`\\s${name}\\s*=\\s*("([^"]*)"|'([^']*)')`, 'i').exec(el);
  return m ? decodeXml(m[2] ?? m[3] ?? '') : null;
}

export function parseNewznab(ix: IndexerConfig, xml: string): { items: SearchItem[]; total: number } {
  const err = /<error\b[^>]*>/i.exec(xml);
  if (err && !/<item\b/i.test(xml)) {
    const code = attrOf(err[0], 'code');
    const desc = attrOf(err[0], 'description') ?? 'Fehler';
    throw new IndexerError(code === '100' || code === '101' || code === '102' ? 'API-Schlüssel ungültig' : `Indexer-Fehler ${code ?? ''}: ${scrub(desc, ix.apiKey)}`.trim(), code === '100' ? 401 : 0);
  }
  const items: SearchItem[] = [];
  for (const m of xml.matchAll(/<item\b[^>]*>([\s\S]*?)<\/item>/gi)) {
    const b = m[1];
    const attrs = new Map<string, string>();
    for (const a of b.matchAll(/<(?:newznab|nntmux|torznab):attr\b[^>]*>/gi)) {
      const n = attrOf(a[0], 'name'), v = attrOf(a[0], 'value');
      if (n && v !== null && !attrs.has(n.toLowerCase())) attrs.set(n.toLowerCase(), v);
    }
    const enc = /<enclosure\b[^>]*>/i.exec(b)?.[0] ?? '';
    const title = tag(b, 'title');
    const link = tag(b, 'link') || attrOf(enc, 'url');
    const guidRaw = tag(b, 'guid') ?? link ?? title;
    if (!title || !guidRaw) continue;
    const guid = guidRaw.replace(/^.*\/details\//i, '').replace(/[?#].*$/, '') || guidRaw;
    const pw = num(attrs.get('password'));
    items.push({
      indexerId: ix.id, indexer: ix.name || 'Newznab',
      guid, title,
      sizeBytes: num(attrs.get('size')) ?? num(attrOf(enc, 'length')) ?? num(tag(b, 'size')) ?? 0,
      category: tag(b, 'category'),
      categoryId: num((attrs.get('category') ?? '').split(',')[0]),
      postedAt: ts(attrs.get('usenetdate')) ?? ts(tag(b, 'pubDate')),
      grabs: num(attrs.get('grabs')), files: num(attrs.get('files')), comments: num(attrs.get('comments')),
      password: pw === 0 || pw === 1 || pw === 2 ? pw : null,
      detailsUrl: tag(b, 'comments')?.replace(/#comments$/, '') ?? null,
      downloadUrl: link,
    });
  }
  const total = num(attrOf(/<newznab:response\b[^>]*>/i.exec(xml)?.[0] ?? '', 'total')) ?? items.length;
  return { items, total };
}

async function nzSearch(ix: IndexerConfig, q: SearchQuery): Promise<{ items: SearchItem[]; total: number }> {
  const p = new URLSearchParams({ t: 'search', q: q.q, apikey: ix.apiKey, extended: '1', limit: String(q.limit ?? 100) });
  if (q.cat) p.set('cat', q.cat);
  if (q.offset) p.set('offset', String(q.offset));
  if (q.maxage) p.set('maxage', String(q.maxage));
  const res = await request(`${nzBase(ix.url)}?${p}`, { Accept: 'application/rss+xml, application/xml' });
  if (!res.ok) throw new IndexerError(res.status === 401 || res.status === 403 ? 'API-Schlüssel ungültig' : res.status === 429 ? 'Abfragelimit erreicht' : `Indexer-Fehler ${res.status}`, res.status);
  return parseNewznab(ix, await res.text());
}

async function nzNzb(ix: IndexerConfig, guid: string, link: string | null): Promise<string> {
  let url = link;
  if (!url || !sameOrigin(url, nzBase(ix.url))) {
    url = `${nzBase(ix.url)}?${new URLSearchParams({ t: 'get', id: guid, apikey: ix.apiKey })}`;
  }
  const res = await request(url, { Accept: 'application/x-nzb, application/xml, */*' });
  if (!res.ok) throw new IndexerError(res.status === 429 ? 'Download-Limit erreicht' : `NZB-Download fehlgeschlagen (${res.status})`, res.status);
  return checkNzb(await res.text());
}

async function nzCaps(ix: IndexerConfig): Promise<Category[]> {
  const res = await request(`${nzBase(ix.url)}?${new URLSearchParams({ t: 'caps', apikey: ix.apiKey })}`, {});
  if (!res.ok) throw new IndexerError(`Indexer-Fehler ${res.status}`, res.status);
  const xml = await res.text();
  const out: Category[] = [];
  for (const m of xml.matchAll(/<category\b([^>]*?)(\/>|>([\s\S]*?)<\/category>)/gi)) {
    const id = num(attrOf(m[1], 'id'));
    if (id === null) continue;
    const subs = [...(m[3] ?? '').matchAll(/<subcat\b[^>]*>/gi)].map((s) => ({ id: Number(attrOf(s[0], 'id')), name: attrOf(s[0], 'name') ?? '' })).filter((s) => Number.isFinite(s.id));
    out.push({ id, name: attrOf(m[1], 'name') ?? String(id), subcategories: subs });
  }
  return out;
}

async function nzTest(ix: IndexerConfig): Promise<{ ok: true; message: string }> {
  const r = await nzSearch(ix, { q: 'test', limit: 1 });
  return { ok: true, message: `Schlüssel gültig (${r.total} Treffer für „test“)` };
}

// ---------------------------------------------------------------- Öffentliche Funktionen

export function checkNzb(text: string): string {
  if (/<nzb\b/i.test(text.slice(0, 4096))) return text;
  let why = '';
  try { why = JSON.parse(text)?.error?.message ?? ''; } catch { /* kein JSON */ }
  throw new IndexerError(`Keine NZB-Datei erhalten${why ? `: ${why}` : ''}`);
}

const collator = new Intl.Collator('de', { sensitivity: 'base', numeric: true });
/** Zusammengeführte Treffer nach der gewählten Sortierung ordnen (Newznab kennt keine Sortierung). */
export function sortItems(items: SearchItem[], sort = 'posted_desc'): void {
  const by: Record<string, (a: SearchItem, b: SearchItem) => number> = {
    posted_desc: (a, b) => (b.postedAt ?? 0) - (a.postedAt ?? 0),
    posted_asc: (a, b) => (a.postedAt ?? 0) - (b.postedAt ?? 0),
    size_desc: (a, b) => b.sizeBytes - a.sizeBytes,
    size_asc: (a, b) => a.sizeBytes - b.sizeBytes,
    name_asc: (a, b) => collator.compare(a.title, b.title),
    name_desc: (a, b) => collator.compare(b.title, a.title),
    stats_desc: (a, b) => (b.grabs ?? 0) - (a.grabs ?? 0),
    files_desc: (a, b) => (b.files ?? 0) - (a.files ?? 0),
    cat_asc: (a, b) => (a.categoryId ?? 0) - (b.categoryId ?? 0),
  };
  items.sort(by[sort] ?? by.posted_desc);
}

function usable(ix: IndexerConfig): boolean { return ix.enabled && !!ix.url && !!ix.apiKey; }

/** Sucht in allen (oder einem) aktiven Indexer(n) gleichzeitig. Fehler einzelner Indexer brechen die Suche nicht ab. */
export async function searchIndexers(list: IndexerConfig[], q: SearchQuery, only?: string): Promise<SearchResult> {
  const targets = list.filter((ix) => usable(ix) && (!only || ix.id === only));
  if (!targets.length) throw new IndexerError('Kein Indexer eingerichtet – bitte unter Einstellungen → Indexer einen API-Schlüssel eintragen', 400);
  const results = await Promise.allSettled(targets.map((ix) => (ix.type === 'newznab' ? nzSearch(ix, q) : tmSearch(ix, q))));
  const out: SearchResult = { items: [], total: 0, errors: [] };
  results.forEach((r, i) => {
    const ix = targets[i];
    if (r.status === 'fulfilled') { out.items.push(...r.value.items); out.total += r.value.total; }
    else out.errors.push({ indexerId: ix.id, indexer: ix.name || ix.type, message: scrub(r.reason?.message ?? String(r.reason), ix.apiKey) });
  });
  if (targets.length > 1 || targets.some((ix) => ix.type === 'newznab')) sortItems(out.items, q.sort);
  return out;
}

export async function fetchNzb(ix: IndexerConfig, guid: string, link: string | null = null): Promise<string> {
  if (!usable(ix)) throw new IndexerError('Indexer ist nicht aktiv oder ohne API-Schlüssel', 400);
  return ix.type === 'newznab' ? nzNzb(ix, guid, link) : tmNzb(ix, guid);
}

export async function testIndexer(ix: IndexerConfig): Promise<{ ok: boolean; message: string }> {
  if (!ix.url) return { ok: false, message: 'Adresse fehlt' };
  if (!ix.apiKey) return { ok: false, message: 'API-Schlüssel fehlt' };
  try { return ix.type === 'newznab' ? await nzTest(ix) : await tmTest(ix); }
  catch (e: any) { return { ok: false, message: scrub(e?.message ?? String(e), ix.apiKey) }; }
}

const capsCache = new Map<string, { at: number; cats: Category[] }>();
export async function indexerCategories(ix: IndexerConfig): Promise<Category[]> {
  const key = `${ix.type}|${ix.url}`;
  const hit = capsCache.get(key);
  if (hit && Date.now() - hit.at < 6 * 3600_000) return hit.cats;
  const cats = ix.type === 'newznab' ? await nzCaps(ix) : await tmCaps(ix);
  capsCache.set(key, { at: Date.now(), cats });
  return cats;
}
