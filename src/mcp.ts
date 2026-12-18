// MCP-Server (Model Context Protocol) für KI-Assistenten wie Claude.
//   node src/main.ts --mcp      (stdio, eine JSON-RPC-Nachricht pro Zeile)
// Spricht ausschließlich mit der lokal laufenden NeoBinz-Instanz über deren HTTP-API
// (127.0.0.1) und startet sie bei Bedarf im Hintergrund. Geheimnisse (Passwörter,
// API-Schlüssel) werden nie ausgegeben – die Suche liefert keine Download-Links.
import { createInterface } from 'node:readline';
import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { resolve, basename } from 'node:path';
import type { Config, StateView, JobView, HistoryView, LogEntry } from './types.ts';
import type { SearchItem, SearchResult } from './indexer.ts';

const PROTOCOL_FALLBACK = '2025-06-18';

type Json = Record<string, any>;
interface Tool { name: string; title: string; description: string; inputSchema: Json; annotations?: Json; run(a: Json): Promise<string> }

export class McpError extends Error {}

// ---------------------------------------------------------------- Formatierung
export function fmtBytes(n: number | null | undefined): string {
  if (n == null || !Number.isFinite(n)) return '–';
  const u = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0, v = n;
  while (v >= 1024 && i < u.length - 1) { v /= 1024; i++; }
  return `${v.toFixed(i === 0 ? 0 : v < 10 ? 2 : 1).replace('.', ',')} ${u[i]}`;
}
function fmtAge(ms: number | null): string {
  if (!ms) return '–';
  const d = (Date.now() - ms) / 86_400_000;
  if (d < 1 / 24) return `${Math.max(1, Math.round(d * 1440))} Min.`;
  if (d < 1) return `${Math.round(d * 24)} Std.`;
  if (d < 365) return `${Math.round(d)} ${Math.round(d) === 1 ? 'Tag' : 'Tage'}`;
  const y = Math.round(d / 365);
  return `${y} ${y === 1 ? 'Jahr' : 'Jahre'}`;
}
function fmtEta(s: number | null): string {
  if (s == null || !Number.isFinite(s)) return '–';
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60);
  return h > 0 ? `${h} Std. ${m} Min.` : `${Math.max(1, m)} Min.`;
}
const STATUS_DE: Record<string, string> = {
  queued: 'wartet', downloading: 'lädt', paused: 'pausiert', verifying: 'prüft (par2)', repairing: 'repariert',
  extracting: 'entpackt', postprocessing: 'Nachbearbeitung', done: 'fertig', failed: 'fehlgeschlagen',
};
const normName = (s: string) => String(s || '').toLowerCase().replace(/\.nzb$/, '').replace(/[\s._-]+/g, '.');

// ---------------------------------------------------------------- Verbindung zu NeoBinz
export interface Client {
  get<T = any>(path: string): Promise<T>;
  send<T = any>(method: string, path: string, body?: unknown, raw?: Buffer): Promise<T>;
}

export function httpClient(base: string, ensureRunning: () => Promise<void>): Client {
  const call = async (method: string, path: string, body?: unknown, raw?: Buffer): Promise<any> => {
    const doFetch = () => fetch(base + path, {
      method,
      headers: { 'X-NeoBinz': '1', ...(body !== undefined ? { 'Content-Type': 'application/json' } : raw ? { 'Content-Type': 'application/x-nzb' } : {}) },
      body: body !== undefined ? JSON.stringify(body) : raw ? new Uint8Array(raw) : undefined,
      signal: AbortSignal.timeout(120_000),
    });
    let res: Response;
    try { res = await doFetch(); }
    catch {
      await ensureRunning();
      res = await doFetch();
    }
    const text = await res.text();
    let data: any = null;
    try { data = text ? JSON.parse(text) : null; } catch { data = text; }
    if (!res.ok) throw new McpError(typeof data?.error === 'string' ? data.error : `NeoBinz meldet HTTP ${res.status}`);
    return data;
  };
  return { get: (p) => call('GET', p), send: call };
}

// ---------------------------------------------------------------- Werkzeuge
export function makeTools(api: Client): Tool[] {
  // Nummern der letzten Suche → Release (damit „lade Nummer 3“ funktioniert)
  let lastResults: SearchItem[] = [];

  const findJob = async (ref: string): Promise<JobView> => {
    const st = await api.get<StateView>('/api/state');
    const r = String(ref ?? '').trim();
    if (!r) throw new McpError('job fehlt (ID oder Teil des Namens)');
    const exact = st.queue.find((j) => j.id === r);
    if (exact) return exact;
    const hits = st.queue.filter((j) => j.name.toLowerCase().includes(r.toLowerCase()));
    if (hits.length === 1) return hits[0];
    if (!hits.length) throw new McpError(`Kein Job in der Warteschlange passt zu „${r}“`);
    throw new McpError(`„${r}“ ist mehrdeutig: ${hits.map((j) => `${j.name} (${j.id})`).join('; ')}`);
  };

  const jobLine = (j: JobView, i: number): string => {
    const pct = (j.progress * 100).toFixed(1).replace('.', ',');
    const parts = [`${i + 1}. ${j.name}`, `   ID ${j.id} · ${STATUS_DE[j.status] ?? j.status} · ${pct} % von ${fmtBytes(j.totalBytes)}`];
    if (j.status === 'downloading' && j.speedBps > 0) parts[1] += ` · ${fmtBytes(j.speedBps)}/s · noch ${fmtEta(j.etaSec)}`;
    if (j.postProgress != null) parts[1] += ` · Nachbearbeitung ${Math.round(j.postProgress)} %${j.postDetail ? ` (${j.postDetail})` : ''}`;
    if (j.message) parts.push(`   ${j.message}`);
    if (j.spaceNote) parts.push(`   Speicher: ${j.spaceNote}`);
    if (j.failedBytes > 0) parts.push(`   fehlende Artikel: ${fmtBytes(j.failedBytes)}`);
    return parts.join('\n');
  };

  const tools: Tool[] = [
    {
      name: 'search',
      title: 'Indexer durchsuchen',
      description: 'Sucht über die in NeoBinz eingerichteten Indexer (z. B. Treasure-Maps, Newznab) nach Releases. Liefert eine nummerierte Liste mit Größe, Alter, Kategorie und Hinweisen (Passwort, schon in der Warteschlange, schon geladen). Mit „download“ und der Nummer wird ein Treffer geladen.',
      inputSchema: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Suchbegriff' },
          limit: { type: 'integer', minimum: 1, maximum: 100, description: 'Anzahl Treffer (Standard 25)' },
          sort: { type: 'string', enum: ['posted_desc', 'posted_asc', 'size_desc', 'size_asc', 'name_asc', 'name_desc', 'stats_desc', 'files_desc'], description: 'Sortierung (Standard: neueste zuerst)' },
          max_age_days: { type: 'integer', minimum: 1, description: 'nur Releases, die höchstens so alt sind' },
          category: { type: 'string', description: 'Kategorie-ID(s) des Indexers, kommagetrennt (siehe categories)' },
          indexer: { type: 'string', description: 'nur diesen Indexer (ID oder Name)' },
        },
        required: ['query'],
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
      async run(a) {
        const q = String(a.query ?? '').trim();
        if (!q) throw new McpError('query fehlt');
        const p = new URLSearchParams({ q, limit: String(Math.min(100, Math.max(1, Number(a.limit) || 25))) });
        if (a.sort) p.set('sort', String(a.sort));
        if (a.max_age_days) p.set('maxage', String(Math.floor(Number(a.max_age_days))));
        if (a.category) p.set('cat', String(a.category));
        if (a.indexer) {
          const cfg = await api.get<Config>('/api/config');
          const ref = String(a.indexer).toLowerCase();
          const ix = (cfg.indexers ?? []).find((x) => x.id === a.indexer || x.name.toLowerCase().includes(ref));
          if (!ix) throw new McpError(`Indexer „${a.indexer}“ nicht gefunden`);
          p.set('ix', ix.id);
        }
        const [r, st] = await Promise.all([api.get<SearchResult>(`/api/search?${p}`), api.get<StateView>('/api/state')]);
        lastResults = r.items;
        const inQueue = new Set(st.queue.map((j) => normName(j.name)));
        const done = new Set(st.history.filter((h) => h.status === 'done').map((h) => normName(h.name)));
        const lines = [`${r.items.length} von ${r.total} Treffern für „${q}“:`];
        r.items.forEach((it, i) => {
          const tags: string[] = [];
          if (it.password === 2) tags.push('Passwort');
          else if (it.password === 1) tags.push('evtl. Passwort');
          if (inQueue.has(normName(it.title))) tags.push('schon in der Warteschlange');
          else if (done.has(normName(it.title))) tags.push('schon geladen');
          const meta = [fmtBytes(it.sizeBytes), `Alter ${fmtAge(it.postedAt)}`, it.category ?? null, it.files != null ? `${it.files} Dateien` : null,
            it.grabs != null ? `${it.grabs}× geladen` : null, it.indexer].filter(Boolean).join(' · ');
          lines.push(`${i + 1}. ${it.title}\n   ${meta}${tags.length ? ` · ⚠ ${tags.join(', ')}` : ''}`);
        });
        for (const e of r.errors) lines.push(`Fehler bei ${e.indexer}: ${e.message}`);
        if (!r.items.length && !r.errors.length) lines.push('Keine Treffer.');
        return lines.join('\n');
      },
    },
    {
      name: 'download',
      title: 'Treffer laden',
      description: 'Lädt einen oder mehrere Treffer der letzten Suche (Nummern aus „search“) als NZB vom Indexer und legt sie in die NeoBinz-Warteschlange.',
      inputSchema: {
        type: 'object',
        properties: {
          numbers: { type: 'array', items: { type: 'integer', minimum: 1 }, description: 'Nummern aus der letzten Suche, z. B. [2] oder [1, 4]' },
          paused: { type: 'boolean', description: 'pausiert hinzufügen (Standard: nein)' },
        },
        required: ['numbers'],
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
      async run(a) {
        const nums: number[] = Array.isArray(a.numbers) ? a.numbers.map(Number) : [Number(a.numbers)];
        if (!lastResults.length) throw new McpError('Keine Suche vorhanden – erst „search“ aufrufen');
        const out: string[] = [];
        for (const n of nums) {
          const it = lastResults[n - 1];
          if (!Number.isInteger(n) || !it) { out.push(`Nr. ${n}: gibt es in der letzten Suche nicht (1–${lastResults.length})`); continue; }
          try {
            const r = await api.send<{ id: string }>('POST', '/api/search/grab', { indexerId: it.indexerId, guid: it.guid, title: it.title, paused: a.paused === true });
            out.push(`Nr. ${n}: „${it.title}“ (${fmtBytes(it.sizeBytes)}) ist in der Warteschlange${a.paused === true ? ' (pausiert)' : ''} – Job-ID ${r.id}`);
          } catch (e: any) {
            out.push(`Nr. ${n}: „${it.title}“ – ${e?.message ?? e}`);
          }
        }
        return out.join('\n');
      },
    },
    {
      name: 'add_nzb',
      title: 'NZB hinzufügen',
      description: 'Fügt eine NZB-Datei (lokaler Pfad) oder einen NZB-Link (http/https) zur Warteschlange hinzu.',
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Pfad zu einer .nzb-Datei auf diesem Rechner' },
          url: { type: 'string', description: 'http(s)-Link zu einer NZB' },
          name: { type: 'string', description: 'Anzeigename (optional)' },
          password: { type: 'string', description: 'Archiv-Passwort (optional)' },
        },
      },
      annotations: { readOnlyHint: false, destructiveHint: false },
      async run(a) {
        if (a.path) {
          const p = resolve(String(a.path));
          if (!/\.nzb$/i.test(p) || !existsSync(p)) throw new McpError(`Keine .nzb-Datei gefunden: ${p}`);
          const q = new URLSearchParams({ name: a.name ? `${a.name}.nzb` : basename(p) });
          if (a.password) q.set('password', String(a.password));
          const r = await api.send<{ ids: string[] }>('POST', `/api/add?${q}`, undefined, await readFile(p));
          return `${basename(p)} hinzugefügt (Job-ID ${r.ids.join(', ')})`;
        }
        if (a.url) {
          if (!/^https?:\/\//i.test(String(a.url))) throw new McpError('url muss mit http:// oder https:// beginnen');
          const r = await api.send<{ ids: string[] }>('POST', '/api/addurl', { url: String(a.url), name: a.name ? String(a.name) : undefined });
          return `NZB-Link hinzugefügt (Job-ID ${r.ids.join(', ')})`;
        }
        throw new McpError('path oder url angeben');
      },
    },
    {
      name: 'status',
      title: 'Status und Warteschlange',
      description: 'Zeigt Gesamtgeschwindigkeit, Restzeit, freien Speicher, Server-Zustand und alle Jobs der Warteschlange mit Fortschritt.',
      inputSchema: { type: 'object', properties: {} },
      annotations: { readOnlyHint: true },
      async run() {
        const st = await api.get<StateView>('/api/state');
        const head = [
          `NeoBinz ${st.version} – ${st.paused ? 'PAUSIERT' : st.speedBps > 0 ? `lädt mit ${fmtBytes(st.speedBps)}/s` : 'bereit'}`,
          `Verbleibend ${fmtBytes(st.queueBytesLeft)} · Restzeit ${fmtEta(st.etaSec)} · frei ${fmtBytes(st.diskFreeBytes)}${st.speedLimitBps ? ` · Limit ${fmtBytes(st.speedLimitBps)}/s` : ''}`,
          `Server: ${st.servers.map((s) => `${s.name} (${s.enabled ? `${s.activeConnections} Verb.` : 'aus'}${s.lastError ? `, Fehler: ${s.lastError}` : ''})`).join('; ') || 'keine'}`,
        ];
        const q = st.queue.length ? st.queue.map(jobLine) : ['Warteschlange ist leer.'];
        return [...head, '', `Warteschlange (${st.queue.length}):`, ...q].join('\n');
      },
    },
    {
      name: 'history',
      title: 'Verlauf',
      description: 'Zeigt die zuletzt fertigen oder fehlgeschlagenen Downloads mit Ergebnis und Zielordner.',
      inputSchema: { type: 'object', properties: { limit: { type: 'integer', minimum: 1, maximum: 100, description: 'Anzahl (Standard 15)' } } },
      annotations: { readOnlyHint: true },
      async run(a) {
        const st = await api.get<StateView>('/api/state');
        const list = [...st.history].sort((x, y) => y.completedAt - x.completedAt).slice(0, Math.min(100, Number(a.limit) || 15));
        if (!list.length) return 'Verlauf ist leer.';
        return list.map((h: HistoryView, i) => `${i + 1}. ${h.name}\n   ID ${h.id} · ${h.status === 'done' ? 'fertig' : 'FEHLGESCHLAGEN'} · ${fmtBytes(h.sizeBytes)} · vor ${fmtAge(h.completedAt)} · ${h.message}\n   Ordner: ${h.path}`).join('\n');
      },
    },
    {
      name: 'pause',
      title: 'Pausieren',
      description: 'Pausiert alle Downloads oder einen einzelnen Job (ID oder Teil des Namens).',
      inputSchema: { type: 'object', properties: { job: { type: 'string', description: 'Job-ID oder Teil des Namens; leer = alles' } } },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
      async run(a) {
        if (!a.job) { await api.send('POST', '/api/pause'); return 'Alle Downloads pausiert.'; }
        const j = await findJob(a.job);
        await api.send('POST', `/api/jobs/${encodeURIComponent(j.id)}/pause`);
        return `„${j.name}“ pausiert.`;
      },
    },
    {
      name: 'resume',
      title: 'Fortsetzen',
      description: 'Setzt alle Downloads oder einen einzelnen Job (ID oder Teil des Namens) fort.',
      inputSchema: { type: 'object', properties: { job: { type: 'string', description: 'Job-ID oder Teil des Namens; leer = alles' } } },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
      async run(a) {
        if (!a.job) { await api.send('POST', '/api/resume'); return 'Downloads laufen weiter.'; }
        const j = await findJob(a.job);
        await api.send('POST', `/api/jobs/${encodeURIComponent(j.id)}/resume`);
        return `„${j.name}“ läuft weiter.`;
      },
    },
    {
      name: 'move_job',
      title: 'Job verschieben',
      description: 'Ändert die Reihenfolge: verschiebt einen Job an eine Position der Warteschlange (1 = ganz oben).',
      inputSchema: { type: 'object', properties: { job: { type: 'string' }, position: { type: 'integer', minimum: 1 } }, required: ['job', 'position'] },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
      async run(a) {
        const j = await findJob(a.job);
        await api.send('POST', `/api/jobs/${encodeURIComponent(j.id)}/move`, { index: Math.max(0, Number(a.position) - 1) });
        return `„${j.name}“ steht jetzt an Position ${Math.max(1, Number(a.position))}.`;
      },
    },
    {
      name: 'remove_job',
      title: 'Job entfernen',
      description: 'Entfernt einen Job aus der Warteschlange. Mit delete_files=true werden auch die schon geladenen Teile gelöscht.',
      inputSchema: { type: 'object', properties: { job: { type: 'string' }, delete_files: { type: 'boolean', description: 'geladene Teile löschen (Standard: nein)' } }, required: ['job'] },
      annotations: { readOnlyHint: false, destructiveHint: true },
      async run(a) {
        const j = await findJob(a.job);
        await api.send('DELETE', `/api/jobs/${encodeURIComponent(j.id)}${a.delete_files === true ? '?files=1' : ''}`);
        return `„${j.name}“ entfernt${a.delete_files === true ? ' (geladene Teile gelöscht)' : ' (geladene Teile bleiben liegen)'}.`;
      },
    },
    {
      name: 'retry',
      title: 'Erneut versuchen',
      description: 'Startet einen fehlgeschlagenen Download aus dem Verlauf erneut (ID aus „history“).',
      inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
      annotations: { readOnlyHint: false, destructiveHint: false },
      async run(a) {
        await api.send('POST', `/api/history/${encodeURIComponent(String(a.id))}/retry`);
        return 'Erneut in die Warteschlange gelegt.';
      },
    },
    {
      name: 'set_speed_limit',
      title: 'Geschwindigkeit begrenzen',
      description: 'Setzt das Download-Limit in MB/s (0 = unbegrenzt).',
      inputSchema: { type: 'object', properties: { mb_per_s: { type: 'number', minimum: 0 } }, required: ['mb_per_s'] },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
      async run(a) {
        const mb = Number(a.mb_per_s);
        if (!Number.isFinite(mb) || mb < 0) throw new McpError('mb_per_s muss ≥ 0 sein');
        await api.send('POST', '/api/speedlimit', { bps: Math.round(mb * 1024 * 1024) });
        return mb === 0 ? 'Limit aufgehoben.' : `Limit: ${mb} MB/s.`;
      },
    },
    {
      name: 'log',
      title: 'Protokoll',
      description: 'Zeigt die letzten Protokollzeilen, optional gefiltert nach Job-Name/Text oder nur Warnungen/Fehler.',
      inputSchema: {
        type: 'object',
        properties: {
          lines: { type: 'integer', minimum: 1, maximum: 500, description: 'Anzahl (Standard 40)' },
          filter: { type: 'string', description: 'nur Zeilen, die diesen Text enthalten' },
          problems_only: { type: 'boolean', description: 'nur Warnungen und Fehler' },
        },
      },
      annotations: { readOnlyHint: true },
      async run(a) {
        let logs = await api.get<LogEntry[]>('/api/log');
        if (a.problems_only) logs = logs.filter((l) => l.level !== 'info');
        if (a.filter) { const f = String(a.filter).toLowerCase(); logs = logs.filter((l) => l.msg.toLowerCase().includes(f)); }
        const n = Math.min(500, Number(a.lines) || 40);
        const sel = logs.slice(-n);
        if (!sel.length) return 'Keine passenden Protokollzeilen.';
        return sel.map((l) => `${new Date(l.time).toLocaleString('de-DE')} ${l.level === 'info' ? '' : l.level.toUpperCase() + ' '}${l.msg}`).join('\n');
      },
    },
    {
      name: 'categories',
      title: 'Indexer-Kategorien',
      description: 'Listet die Kategorien (IDs) eines Indexers, z. B. um die Suche einzugrenzen.',
      inputSchema: { type: 'object', properties: { indexer: { type: 'string', description: 'ID oder Name (Standard: erster aktiver)' } } },
      annotations: { readOnlyHint: true, openWorldHint: true },
      async run(a) {
        let q = '';
        if (a.indexer) {
          const cfg = await api.get<Config>('/api/config');
          const ref = String(a.indexer).toLowerCase();
          const ix = (cfg.indexers ?? []).find((x) => x.id === a.indexer || x.name.toLowerCase().includes(ref));
          if (!ix) throw new McpError(`Indexer „${a.indexer}“ nicht gefunden`);
          q = `?ix=${encodeURIComponent(ix.id)}`;
        }
        const cats = await api.get<Array<{ id: number; name: string; subcategories: Array<{ id: number; name: string }> }>>(`/api/indexers/categories${q}`);
        if (!cats.length) return 'Kein Indexer eingerichtet oder keine Kategorien.';
        return cats.map((c) => `${c.id} ${c.name}${c.subcategories.length ? '\n' + c.subcategories.map((s) => `   ${s.id} ${s.name}`).join('\n') : ''}`).join('\n');
      },
    },
  ];
  return tools;
}

// ---------------------------------------------------------------- JSON-RPC über stdio
export function createMcpHandler(tools: Tool[], version: string) {
  const byName = new Map(tools.map((t) => [t.name, t]));
  return async (msg: Json): Promise<Json | null> => {
    const id = msg?.id;
    const isRequest = id !== undefined && id !== null;
    const reply = (result: Json) => ({ jsonrpc: '2.0', id, result });
    const fail = (code: number, message: string) => ({ jsonrpc: '2.0', id: isRequest ? id : null, error: { code, message } });
    if (msg?.jsonrpc !== '2.0' || typeof msg.method !== 'string') return isRequest ? fail(-32600, 'Ungültige Anfrage') : null;
    switch (msg.method) {
      case 'initialize':
        return reply({
          protocolVersion: typeof msg.params?.protocolVersion === 'string' ? msg.params.protocolVersion : PROTOCOL_FALLBACK,
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: 'neobinz', title: 'NeoBinz', version },
          instructions: 'NeoBinz ist ein Usenet-NZB-Downloader. Mit „search“ über die eingerichteten Indexer suchen, '
            + 'Treffer mit „download“ (Nummern aus der Suche) laden, mit „status“ Fortschritt sehen. '
            + 'Vor „remove_job“ mit delete_files=true beim Nutzer nachfragen.',
        });
      case 'ping': return isRequest ? reply({}) : null;
      case 'tools/list':
        return reply({ tools: tools.map(({ name, title, description, inputSchema, annotations }) => ({ name, title, description, inputSchema, annotations })) });
      case 'tools/call': {
        const t = byName.get(msg.params?.name);
        if (!t) return fail(-32602, `Unbekanntes Werkzeug: ${msg.params?.name}`);
        try {
          const text = await t.run(msg.params?.arguments ?? {});
          return reply({ content: [{ type: 'text', text }] });
        } catch (e: any) {
          const m = e instanceof McpError ? e.message : `NeoBinz nicht erreichbar oder Fehler: ${e?.message ?? e}`;
          return reply({ content: [{ type: 'text', text: m }], isError: true });
        }
      }
      default:
        if (msg.method.startsWith('notifications/')) return null;
        return isRequest ? fail(-32601, `Methode nicht unterstützt: ${msg.method}`) : null;
    }
  };
}

/** stdio-Schleife. stdout gehört ausschließlich dem Protokoll – Meldungen gehen nach stderr. */
export async function runMcpServer(opts: { base: string; version: string; startApp: () => void }): Promise<void> {
  console.log = console.error; // nichts anderes darf auf stdout landen
  let starting: Promise<void> | null = null;
  const ensureRunning = (): Promise<void> => {
    starting ??= (async () => {
      console.error('NeoBinz läuft nicht – wird im Hintergrund gestartet …');
      opts.startApp();
      const t0 = Date.now();
      while (Date.now() - t0 < 30_000) {
        await new Promise((r) => setTimeout(r, 500));
        try { if ((await fetch(opts.base + '/api/ping', { signal: AbortSignal.timeout(2000) })).ok) return; } catch { /* noch nicht da */ }
      }
      throw new McpError('NeoBinz ließ sich nicht starten');
    })().finally(() => { starting = null; });
    return starting;
  };
  const handle = createMcpHandler(makeTools(httpClient(opts.base, ensureRunning)), opts.version);
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  const write = (m: Json) => process.stdout.write(JSON.stringify(m) + '\n');
  const pending = new Set<Promise<void>>();
  rl.on('line', (line) => {
    if (!line.trim()) return;
    let msg: any;
    try { msg = JSON.parse(line); } catch { write({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Ungültiges JSON' } }); return; }
    const p = handle(msg).then((r) => { if (r) write(r); }, (e) => write({ jsonrpc: '2.0', id: msg?.id ?? null, error: { code: -32603, message: String(e?.message ?? e) } }))
      .finally(() => pending.delete(p));
    pending.add(p);
  });
  await new Promise<void>((r) => rl.on('close', () => r()));
  await Promise.allSettled([...pending]);
}

export function spawnDetached(cmd: string, args: string[]): void {
  spawn(cmd, args, { detached: true, stdio: 'ignore', windowsHide: true }).unref();
}

/** Befehl, mit dem ein KI-Client (Claude Code, Claude Desktop …) die Schnittstelle startet. */
export function mcpLaunchInfo(rootDir: string, nodePath = process.execPath): { command: string; args: string[]; claudeCode: string; desktopJson: string } {
  const main = resolve(rootDir, 'src', 'main.ts');
  const args = [main, '--mcp'];
  const q = (s: string) => (/[\s"]/.test(s) ? `"${s.replace(/"/g, '\\"')}"` : s);
  return {
    command: nodePath,
    args,
    claudeCode: `claude mcp add --scope user neobinz -- ${q(nodePath)} ${args.map(q).join(' ')}`,
    desktopJson: JSON.stringify({ mcpServers: { neobinz: { command: nodePath, args } } }, null, 2),
  };
}
