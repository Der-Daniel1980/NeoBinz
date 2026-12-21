// Regressionstests 0.6.1 (Engine mit Mock-NNTP): Verbindungs-, Anmelde- und Plattenfehler (K1),
// keine falsche „repariert“-Meldung und CRC-Artikel vom Backup (H3), keine hängenden Jobs (H5),
// Fehler beim Fertigstellen einer Datei und zu lange Namen (H7, M5).
// Ports nur aus 7000–7049 (robustheit.test.ts nutzt 7050–7099).
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, existsSync, chmodSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, basename } from 'node:path';
import { randomBytes } from 'node:crypto';

const home = mkdtempSync(join(tmpdir(), 'neobinz-fehler-'));
process.env.NEOBINZ_HOME = join(home, 'data');

const { Engine } = await import('../src/engine.ts');
const { defaultConfig, normalizeServer } = await import('../src/config.ts');
const { startMockNntp } = await import('./helpers/mock-nntp.ts');
const { makeTestRelease } = await import('./helpers/make-nzb.ts');
const { freePortIn } = await import('./helpers/ports.ts');

type EngineT = InstanceType<typeof Engine>;
const port = () => freePortIn(7000, 7049);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const mocks: Array<{ close(): Promise<void> }> = [];
const readOnly: string[] = [];
/** Schreibschutz per chmod wirkt nicht als root und nicht bei Ordnern unter Windows. */
const noChmod = (typeof process.getuid === 'function' && process.getuid() === 0) || process.platform === 'win32';
const chmodSkip = { skip: noChmod && 'chmod wirkt hier nicht (root bzw. Windows)' };
after(async () => {
  for (const d of readOnly) { try { chmodSync(d, 0o755); } catch { /* weg */ } }
  for (const m of mocks) await m.close();
  await new Promise((r) => setTimeout(r, 300));
  try { rmSync(home, { recursive: true, force: true }); } catch { /* evtl. noch belegt */ }
});

async function waitFor(fn: () => boolean, ms = 30_000, what = 'Bedingung'): Promise<void> {
  const t0 = Date.now();
  while (!fn()) {
    if (Date.now() - t0 > ms) throw new Error(`Zeitüberschreitung: ${what}`);
    await sleep(25);
  }
}

interface Srv { port: number; priority?: number; id?: string; name?: string; password?: string; connections?: number; enabled?: boolean }

function makeCfg(sub: string, servers: Srv[]) {
  process.env.NEOBINZ_HOME = join(home, sub, 'data');
  const cfg = defaultConfig();
  cfg.downloadDir = join(home, sub, 'inc');
  cfg.completeDir = join(home, sub, 'done');
  cfg.minFreeSpaceMB = 0;
  cfg.tools.par2 = '';
  cfg.servers = servers.map((s, i) => normalizeServer({
    id: s.id, name: s.name ?? `S${i}`, host: '127.0.0.1', port: s.port, ssl: false, connections: s.connections ?? 2,
    priority: s.priority ?? 0, username: 'u', password: s.password ?? 'p', enabled: s.enabled,
  }));
  return cfg;
}

/** Anzahl FAILED-Segmente aller Jobs der Warteschlange. */
function failedSegments(e: EngineT): number {
  return e.jobs.reduce((a, j) => a + j.files.reduce((b, f) => b + f.segFailed, 0), 0);
}
const logLines = (e: EngineT, re: RegExp) => e.logs.filter((l) => re.test(l.msg));

// ---------------------------------------------------------------- K1

test('K1: Server 10 s nicht erreichbar → kein Artikel FAILED, Job wird vollständig', async () => {
  const data = randomBytes(400_000);
  const rel = makeTestRelease([{ name: 'netz.bin', data }], { segmentSize: 50_000 });
  const p = await port();
  const engine = new Engine(makeCfg('outage', [{ port: p, connections: 4 }]));
  await engine.start();
  let srv: Awaited<ReturnType<typeof startMockNntp>> | null = null;
  try {
    await engine.addNzb(rel.nzbXml, 'Ausfall.nzb');
    // 10 s lang lauscht niemand auf dem Port (Verbindung abgelehnt)
    const t0 = Date.now();
    while (Date.now() - t0 < 10_000) {
      assert.equal(failedSegments(engine), 0, 'während des Ausfalls kein FAILED');
      await sleep(200);
    }
    assert.equal(engine.history.length, 0);
    srv = await startMockNntp({ articles: rel.articles, username: 'u', password: 'p', port: p });
    mocks.push(srv);
    await waitFor(() => engine.history.length === 1, 60_000, 'Job fertig');
    const h = engine.history[0];
    assert.equal(h.status, 'done', h.message + '\n' + h.log.join('\n'));
    assert.ok(readFileSync(join(h.path, 'netz.bin')).equals(data));
    assert.doesNotMatch(h.message, /fehlend|unvollständig/);
    const warns = logLines(engine, /^Server S0: .+ – neuer Versuch in \d+ s$/);
    assert.equal(warns.length, 1, `eine Warnung pro Fehlerserie: ${JSON.stringify(warns)}`);
    assert.equal(warns[0].level, 'warn');
    assert.match(warns[0].msg, /neuer Versuch in 5 s$/);
    assert.equal(logLines(engine, /^Server S0: wieder erreichbar$/).length, 1);
  } finally {
    await engine.stop();
    await srv?.close();
  }
});

test('K1: falsches Passwort (482) über mehrere Backoff-Runden → kein Artikel FAILED', async () => {
  process.env.NEOBINZ_TEST_FAST = '1';
  const data = randomBytes(200_000);
  const rel = makeTestRelease([{ name: 'login.bin', data }], { segmentSize: 50_000 });
  const srv = await startMockNntp({ articles: rel.articles, username: 'u', password: 'p', authFailText: '482 Authentication rejected', port: await port() });
  mocks.push(srv);
  const engine = new Engine(makeCfg('auth', [{ port: srv.port, password: 'falsch', connections: 1 }]));
  await engine.start();
  try {
    await engine.addNzb(rel.nzbXml, 'Anmeldung.nzb');
    // mindestens vier Anmeldeversuche = drei Backoff-Runden (1 s → 2 s → 4 s im Testmodus)
    await waitFor(() => srv.stats.authAttempts >= 4, 20_000, 'Anmeldeversuche');
    assert.equal(failedSegments(engine), 0, 'Anmeldefehler gehen nicht zu Lasten der Artikel');
    assert.equal(engine.history.length, 0);
    assert.match(engine.state().servers[0].lastError ?? '', /Anmeldung fehlgeschlagen \(482\)/);
    assert.equal(logLines(engine, /^Server S0: Anmeldung fehlgeschlagen \(482\).* – neuer Versuch in /).length, 1, 'nur eine Warnung');
    // Anbieter nimmt das Passwort wieder an (z. B. Konto verlängert)
    srv.opts.password = 'falsch';
    await waitFor(() => engine.history.length === 1, 30_000, 'Job fertig');
    const h = engine.history[0];
    assert.equal(h.status, 'done', h.message + '\n' + h.log.join('\n'));
    assert.ok(readFileSync(join(h.path, 'login.bin')).equals(data));
    assert.equal(logLines(engine, /^Server S0: wieder erreichbar$/).length, 1);
  } finally {
    delete process.env.NEOBINZ_TEST_FAST;
    await engine.stop();
  }
});

test('0.6.4: BODY 502 „Kontingent aufgebraucht“ → kein Artikel FAILED, Server pausiert, danach fertig', async () => {
  process.env.NEOBINZ_TEST_FAST = '1';
  const data = randomBytes(300_000);
  const rel = makeTestRelease([{ name: 'quota.bin', data }], { segmentSize: 50_000 });
  const srv = await startMockNntp({ articles: rel.articles, username: 'u', password: 'p', bodyReply: '502 Download quota exceeded', port: await port() });
  mocks.push(srv);
  const engine = new Engine(makeCfg('quota', [{ port: srv.port, connections: 3 }]));
  await engine.start();
  try {
    await engine.addNzb(rel.nzbXml, 'Kontingent.nzb');
    // mehrere Backoff-Runden mit abgelehnten Abrufen (früher: nach 4 Antworten je Artikel FAILED)
    await waitFor(() => srv.stats.bodyRequests >= 12, 30_000, 'BODY-Versuche');
    assert.equal(failedSegments(engine), 0, 'Ablehnungen des Servers zählen nicht als fehlende Artikel');
    assert.equal(engine.history.length, 0);
    assert.match(engine.state().servers[0].lastError ?? '', /Server lehnt den Abruf ab \(502/);
    assert.equal(logLines(engine, /^Server S0: Server lehnt den Abruf ab \(502.* – neuer Versuch in /).length, 1, 'eine Warnung pro Serie');
    srv.opts.bodyReply = undefined; // Kontingent wieder frei
    await waitFor(() => engine.history.length === 1, 60_000, 'Job fertig');
    const h = engine.history[0];
    assert.equal(h.status, 'done', h.message + '\n' + h.log.join('\n'));
    assert.ok(readFileSync(join(h.path, 'quota.bin')).equals(data));
  } finally {
    delete process.env.NEOBINZ_TEST_FAST;
    await engine.stop();
  }
});

test('0.6.4: Hauptserver lehnt ab (502 Kontingent), Backup hat noch nichts geliefert → Backup übernimmt', async () => {
  process.env.NEOBINZ_TEST_FAST = '1';
  const data = randomBytes(300_000);
  const rel = makeTestRelease([{ name: 'backup.bin', data }], { segmentSize: 50_000 });
  const main = await startMockNntp({ articles: rel.articles, username: 'u', password: 'p', bodyReply: '502 Download quota exceeded', port: await port() });
  const backup = await startMockNntp({ articles: rel.articles, username: 'u', password: 'p', port: await port() });
  mocks.push(main, backup);
  const engine = new Engine(makeCfg('quota-backup', [{ port: main.port, priority: 0 }, { port: backup.port, priority: 1 }]));
  await engine.start();
  try {
    await engine.addNzb(rel.nzbXml, 'Backup.nzb');
    await waitFor(() => engine.history.length === 1, 60_000, 'Job über Backup fertig');
    const h = engine.history[0];
    assert.equal(h.status, 'done', h.message + '\n' + h.log.join('\n'));
    assert.ok(readFileSync(join(h.path, 'backup.bin')).equals(data));
    assert.equal(logLines(engine, /^Server S0: lehnt Abrufe ab – andere Server übernehmen$/).length, 1);
  } finally {
    delete process.env.NEOBINZ_TEST_FAST;
    await engine.stop();
  }
});

test('0.6.4: Serveränderung behält den Zustand (ausgefallen, letzte Antwort) desselben Servers', async () => {
  const engine = new Engine(makeCfg('keep-state', [{ port: 1, connections: 1 }, { port: 2, connections: 1 }]));
  (engine as any).running = false;
  engine.startWorkers();
  const [a, b] = (engine as any).servers;
  a.lastBodyOk = 12345;
  b.down = true; b.downUntil = Date.now() + 60_000; b.failingSince = 1;
  const cfg = structuredClone(engine.cfg);
  cfg.servers[0].connections = 3; // nur die Verbindungszahl ändert sich
  await engine.applyConfig(cfg);
  const [a2, b2] = (engine as any).servers;
  assert.notEqual(a2, a, 'neue Laufzeitdaten');
  assert.equal(a2.lastBodyOk, 12345);
  assert.equal(b2.down, true, 'bleibt ausgefallen');
  // anderer Zugang (Host geändert): frischer Zustand
  const cfg2 = structuredClone(engine.cfg);
  cfg2.servers[1].host = '127.0.0.2';
  await engine.applyConfig(cfg2);
  assert.equal((engine as any).servers[1].down, false);
});

test('0.6.4: Backup-Server mit einzelnen Fehlern weit auseinander → nicht als ausgefallen übersprungen', async () => {
  process.env.NEOBINZ_TEST_FAST = '1';
  try {
    const engine = new Engine(makeCfg('serie', [{ port: 1, connections: 1 }, { port: 2, connections: 1 }]));
    // ohne start(): nur die Serverlogik prüfen
    (engine as any).running = false;
    engine.startWorkers();
    const [a, b] = (engine as any).servers;
    const now = Date.now();
    a.lastBodyOk = now; // Hauptserver liefert
    b.failingSince = now - 60_000; b.lastFailAt = now - 60_000; // ein einzelner Fehler vor 60 s (Testmodus: Serienpause 8 s)
    engine.serverFailed(b, 'Verbindung abgelehnt');
    assert.equal(b.down, false, 'neuer Fehler nach langer Pause beginnt eine neue Serie');
    assert.ok(now - b.failingSince < 1_000);
    // durchgehende Serie über die Ausfallzeit (Testmodus 3 s) → ausgefallen, danach automatisch wieder versucht
    b.failingSince = Date.now() - 4_000; b.lastFailAt = Date.now() - 1_000;
    engine.serverFailed(b, 'Verbindung abgelehnt');
    assert.equal(b.down, true);
    engine.expireDown(b.downUntil + 1);
    assert.equal(b.down, false, 'Ausfall läuft ab');
    assert.equal(b.failingSince, 0);
    assert.equal(logLines(engine, /^Server S1: wird wieder versucht$/).length, 1);
    // Probezeit: der nächste Fehler setzt sofort wieder „ausgefallen“, doppelt so lange
    const before = Date.now();
    engine.serverFailed(b, 'Verbindung abgelehnt');
    assert.equal(b.down, true, 'erneuter Fehler nach Ablauf → gleich wieder ausgefallen');
    assert.ok(b.downUntil - before >= 6_000 - 50, `doppelte Dauer (${b.downUntil - before} ms)`);
    assert.equal(logLines(engine, /^Server S1: weiterhin nicht nutzbar – wird für fehlende Artikel übersprungen$/).length, 1);
  } finally {
    delete process.env.NEOBINZ_TEST_FAST;
  }
});

test('K1: schreibgeschützter Job-Ordner → Downloads pausiert, eine Logzeile, kein Artikel FAILED', chmodSkip, async () => {
  const data = randomBytes(300_000);
  const rel = makeTestRelease([{ name: 'platte.bin', data }], { segmentSize: 50_000 });
  const srv = await startMockNntp({ articles: rel.articles, username: 'u', password: 'p', port: await port() });
  mocks.push(srv);
  const engine = new Engine(makeCfg('disk', [{ port: srv.port, connections: 2 }]));
  await engine.start();
  try {
    const jid = await engine.addNzb(rel.nzbXml, 'Schreibschutz.nzb', { paused: true });
    const job = engine.jobs.find((j) => j.id === jid)!;
    mkdirSync(job.dir, { recursive: true });
    chmodSync(job.dir, 0o555);
    readOnly.push(job.dir);
    engine.pauseJob(jid, false);
    await waitFor(() => engine.paused, 20_000, 'global pausiert');
    await sleep(1500); // weitere fehlschlagende Schreibvorgänge dürfen keine zweite Zeile erzeugen
    const lines = logLines(engine, /^Schreibfehler: /);
    assert.equal(lines.length, 1, JSON.stringify(lines));
    assert.equal(lines[0].level, 'error');
    assert.match(lines[0].msg, /^Schreibfehler: .+ – Downloads pausiert$/);
    assert.equal(failedSegments(engine), 0);
    assert.equal(engine.state().servers[0].errors, 0, 'Server wird nicht bestraft');
    const conns = srv.stats.connections;
    // Rechte zurück, Downloads fortsetzen → Job wird fertig, über die bestehenden Verbindungen
    chmodSync(job.dir, 0o755);
    engine.setPaused(false);
    await waitFor(() => engine.history.length === 1, 30_000, 'Job fertig');
    const h = engine.history[0];
    assert.equal(h.status, 'done', h.message + '\n' + h.log.join('\n'));
    assert.ok(readFileSync(join(h.path, 'platte.bin')).equals(data));
    assert.equal(srv.stats.connections, conns, 'NNTP-Verbindungen blieben erhalten');
  } finally {
    await engine.stop();
  }
});

// ---------------------------------------------------------------- H3

test('H3: fehlende Artikel ohne par2 → Verlauf „failed“ mit „unvollständig“ statt „repariert“', async () => {
  const data = randomBytes(300_000);
  const rel = makeTestRelease([{ name: 'loch.bin', data }], { segmentSize: 50_000 });
  const partial = new Map(rel.articles);
  partial.delete([...rel.articles.keys()][2]);
  const srv = await startMockNntp({ articles: partial, username: 'u', password: 'p', port: await port() });
  mocks.push(srv);
  const engine = new Engine(makeCfg('incomplete', [{ port: srv.port }]));
  await engine.start();
  try {
    await engine.addNzb(rel.nzbXml, 'Loch.nzb');
    await waitFor(() => engine.history.length === 1, 30_000, 'Job abgeschlossen');
    const h = engine.history[0];
    assert.equal(h.status, 'failed', h.message);
    assert.match(h.message, / – unvollständig: 1 Artikel fehlen bzw\. fehlerhaft, keine par2-Prüfung möglich$/);
    assert.doesNotMatch(h.message, /repariert/);
    assert.ok(existsSync(join(h.path, 'loch.bin')), 'Datei bleibt, wo die Nachbearbeitung sie hingelegt hat');
  } finally {
    await engine.stop();
  }
});

test('H3: CRC-Fehler auf dem Hauptserver → Artikel kommt vom Backup, crcErrors bleibt 0', async () => {
  const data = randomBytes(400_000);
  const rel = makeTestRelease([{ name: 'crc.bin', data }], { segmentSize: 50_000 });
  const ids = [...rel.articles.keys()];
  const corrupt = new Set([ids[1], ids[5]]);
  const primary = await startMockNntp({ articles: rel.articles, username: 'u', password: 'p', corruptIds: corrupt, port: await port() });
  const backup = await startMockNntp({ articles: rel.articles, username: 'u', password: 'p', port: await port() });
  mocks.push(primary, backup);
  const engine = new Engine(makeCfg('crc', [{ port: primary.port, priority: 0 }, { port: backup.port, priority: 1 }]));
  await engine.start();
  let crcSeen = -1;
  engine.on('tick', () => { const j = engine.jobs[0]; if (j) crcSeen = Math.max(crcSeen, j.files.reduce((a, f) => a + f.crcErrors, 0)); });
  try {
    await engine.addNzb(rel.nzbXml, 'Pruefsumme.nzb');
    const job = engine.jobs[0];
    await waitFor(() => engine.history.length === 1, 30_000, 'Job fertig');
    const h = engine.history[0];
    assert.equal(h.status, 'done', h.message + '\n' + h.log.join('\n'));
    assert.ok(readFileSync(join(h.path, 'crc.bin')).equals(data), 'Datei ohne CRC-Fehler');
    assert.equal(backup.stats.bodyRequests, corrupt.size, 'Backup nur für die CRC-Artikel');
    assert.equal(job.files[0].crcErrors, 0);
    assert.ok(crcSeen <= 0);
  } finally {
    await engine.stop();
  }
});

test('H3: CRC-Fehler ohne weiteren Server → Teil wird übernommen und gezählt (ohne par2: unvollständig)', async () => {
  const data = randomBytes(200_000);
  const rel = makeTestRelease([{ name: 'crc2.bin', data }], { segmentSize: 50_000 });
  const srv = await startMockNntp({ articles: rel.articles, username: 'u', password: 'p', corruptIds: new Set([[...rel.articles.keys()][0]]), port: await port() });
  mocks.push(srv);
  const engine = new Engine(makeCfg('crc-only', [{ port: srv.port }]));
  await engine.start();
  try {
    await engine.addNzb(rel.nzbXml, 'Nur Ein Server.nzb');
    const job = engine.jobs[0];
    await waitFor(() => engine.history.length === 1, 30_000, 'Job abgeschlossen');
    assert.equal(job.files[0].crcErrors, 1);
    assert.equal(srv.stats.bodyRequests, rel.articles.size, 'kein zweiter Versuch auf demselben Server');
    const h = engine.history[0];
    assert.equal(h.status, 'failed');
    assert.match(h.message, /unvollständig: 1 Artikel fehlen bzw\. fehlerhaft/);
  } finally {
    await engine.stop();
  }
});

// ---------------------------------------------------------------- H5

test('H5: Backup wird deaktiviert, während ein Artikel in „retry“ liegt → Job schließt ab', async () => {
  const data = randomBytes(300_000);
  const rel = makeTestRelease([{ name: 'haengt.bin', data }], { segmentSize: 50_000 });
  const partial = new Map(rel.articles);
  partial.delete([...rel.articles.keys()][3]);
  const primary = await startMockNntp({ articles: partial, username: 'u', password: 'p', port: await port() });
  mocks.push(primary);
  const deadPort = await port(); // Backup: niemand lauscht → gesperrt mit Backoff
  const cfg = makeCfg('hang', [{ port: primary.port, priority: 0 }, { port: deadPort, priority: 1 }]);
  const engine = new Engine(cfg);
  await engine.start();
  try {
    await engine.addNzb(rel.nzbXml, 'Haengt.nzb');
    const job = engine.jobs[0];
    await waitFor(() => primary.stats.bodyRequests >= rel.articles.size && job.retry.length > 0 && job.files[0].segDone === rel.articles.size - 1, 20_000, 'Artikel liegt in retry');
    await sleep(500);
    assert.equal(engine.history.length, 0, 'Backup ist noch zuständig – Job wartet');
    assert.equal(failedSegments(engine), 0);
    await engine.applyConfig({ ...cfg, servers: cfg.servers.map((s, i) => (i === 1 ? { ...s, enabled: false } : s)) });
    await waitFor(() => engine.history.length === 1, 15_000, 'Job abgeschlossen statt zu hängen');
    const h = engine.history[0];
    assert.equal(h.status, 'failed');
    assert.match(h.message, /unvollständig: 1 Artikel/);
  } finally {
    await engine.stop();
  }
});

test('H5: serverIds in queue.json – andere Serverliste beim Laden setzt die tried-Bits zurück', async () => {
  const data = randomBytes(300_000);
  const rel = makeTestRelease([{ name: 'ids.bin', data }], { segmentSize: 50_000 });
  const partial = new Map(rel.articles);
  partial.delete([...rel.articles.keys()][1]);
  const a = await startMockNntp({ articles: partial, username: 'u', password: 'p', port: await port() });
  const c = await startMockNntp({ articles: rel.articles, username: 'u', password: 'p', port: await port() });
  mocks.push(a, c);
  const deadPort = await port();
  const e1 = new Engine(makeCfg('ids', [{ id: 'srvA', port: a.port, priority: 0 }, { id: 'srvB', port: deadPort, priority: 1 }]));
  await e1.start();
  await e1.addNzb(rel.nzbXml, 'Server Ids.nzb');
  const j1 = e1.jobs[0];
  await waitFor(() => j1.retry.length > 0 && j1.files[0].segDone === rel.articles.size - 1, 20_000, 'Artikel liegt in retry');
  await e1.stop();
  const q = JSON.parse(readFileSync(join(home, 'ids', 'data', 'queue.json'), 'utf8'));
  assert.deepEqual(q.serverIds, ['srvA', 'srvB']);

  // Neue Liste: C (hat alles) an Position 0, A an Position 1. Ohne Zurücksetzen hieße Bit 0 jetzt „C hatte ihn nicht“.
  const e2 = new Engine(makeCfg('ids', [{ id: 'srvC', port: c.port, priority: 0 }, { id: 'srvA', port: a.port, priority: 0 }]));
  await e2.start();
  try {
    await waitFor(() => e2.history.length === 1, 30_000, 'Job fertig');
    const h = e2.history[0];
    assert.equal(h.status, 'done', h.message + '\n' + h.log.join('\n'));
    assert.ok(readFileSync(join(h.path, 'ids.bin')).equals(data));
  } finally {
    await e2.stop();
  }
});

// ---------------------------------------------------------------- H7 + M5

test('M5: Dateiname aus 130 × „ä“ + „.mkv“ → fertiger Job mit gekürztem Namen', async () => {
  const data = randomBytes(120_000);
  const long = 'ä'.repeat(130) + '.mkv';
  const rel = makeTestRelease([{ name: long, data }], { segmentSize: 50_000 });
  const srv = await startMockNntp({ articles: rel.articles, username: 'u', password: 'p', port: await port() });
  mocks.push(srv);
  const engine = new Engine(makeCfg('longfile', [{ port: srv.port }]));
  await engine.start();
  try {
    await engine.addNzb(rel.nzbXml, 'Lang.nzb');
    await waitFor(() => engine.history.length === 1, 30_000, 'Job fertig');
    const h = engine.history[0];
    assert.equal(h.status, 'done', h.message + '\n' + h.log.join('\n'));
    const names = readdirSync(h.path);
    assert.equal(names.length, 1);
    assert.ok(Buffer.byteLength(names[0]) <= 240, `${Buffer.byteLength(names[0])} Byte`);
    assert.ok(names[0].endsWith('.mkv') && names[0].startsWith('ä'.repeat(100)), names[0]);
    assert.ok(readFileSync(join(h.path, names[0])).equals(data));
  } finally {
    await engine.stop();
  }
});

test('M5: langer Jobname mit Umlauten → Ordnername höchstens 200 Byte vor .<12 Hex>, Job wird fertig', async () => {
  const data = randomBytes(80_000);
  const rel = makeTestRelease([{ name: 'a.bin', data }], { segmentSize: 50_000 });
  const srv = await startMockNntp({ articles: rel.articles, username: 'u', password: 'p', port: await port() });
  mocks.push(srv);
  const engine = new Engine(makeCfg('longname', [{ port: srv.port }]));
  await engine.start();
  try {
    await engine.addNzb(rel.nzbXml, 'Ö'.repeat(130) + '.nzb');
    const job = engine.jobs[0];
    assert.ok(Buffer.byteLength(job.name) <= 240);
    const stem = basename(job.dir).replace(/\.[0-9a-f]{12}$/, '');
    assert.ok(Buffer.byteLength(stem) <= 200, `${Buffer.byteLength(stem)} Byte`);
    assert.equal(stem, 'Ö'.repeat(100));
    await waitFor(() => engine.history.length === 1, 30_000, 'Job fertig');
    const h = engine.history[0];
    assert.equal(h.status, 'done', h.message + '\n' + h.log.join('\n'));
    assert.ok(readFileSync(join(h.path, 'a.bin')).equals(data));
  } finally {
    await engine.stop();
  }
});

/** Lädt langsam (ein Artikel ~200 ms), damit der Job-Ordner zwischen erstem Teil und Fertigstellen schreibgeschützt werden kann. */
async function slowJob(sub: string, name: string) {
  const data = randomBytes(12 * 20_000);
  const rel = makeTestRelease([{ name, data }], { segmentSize: 20_000 });
  const srv = await startMockNntp({ articles: rel.articles, username: 'u', password: 'p', latencyMs: 200, port: await port() });
  mocks.push(srv);
  const engine = new Engine(makeCfg(sub, [{ port: srv.port, connections: 1 }]));
  await engine.start();
  await engine.addNzb(rel.nzbXml, `${sub}.nzb`);
  const job = engine.jobs[0];
  const part = join(job.dir, '0000.neobinz-part');
  await waitFor(() => existsSync(part), 10_000, 'erste Teildatei');
  chmodSync(job.dir, 0o555); // Datei-Handle ist offen: weitere Teile werden geschrieben, das Umbenennen scheitert
  readOnly.push(job.dir);
  return { engine, job, data };
}

test('H7: Ordner kurz (3 s) schreibgeschützt → Datei wird danach doch noch fertiggestellt', chmodSkip, async () => {
  const { engine, job, data } = await slowJob('ro-kurz', 'kurz.bin');
  try {
    const t0 = Date.now();
    await waitFor(() => logLines(engine, /konnte nicht fertiggestellt werden/).length > 0, 15_000, 'Fehler beim Fertigstellen');
    await sleep(Math.max(0, 3000 - (Date.now() - t0)));
    chmodSync(job.dir, 0o755);
    await waitFor(() => engine.history.length === 1, 60_000, 'Job fertig');
    const h = engine.history[0];
    assert.equal(h.status, 'done', h.message + '\n' + h.log.join('\n'));
    assert.ok(readFileSync(join(h.path, 'kurz.bin')).equals(data));
    const warns = logLines(engine, /konnte nicht fertiggestellt werden/);
    assert.equal(warns.length, 1, 'eine Warnung beim ersten Fehler');
    assert.equal(warns[0].level, 'warn');
    assert.match(warns[0].msg, /kurz\.bin: konnte nicht fertiggestellt werden: .+ – neuer Versuch in 2 s$/);
  } finally {
    try { chmodSync(job.dir, 0o755); } catch { /* weg */ }
    await engine.stop();
  }
});

test('H7: Ordner dauerhaft schreibgeschützt → Job endet mit „failed“ statt zu hängen', chmodSkip, async () => {
  process.env.NEOBINZ_TEST_FAST = '1'; // 5 Wiederholungen nach 0,2 … 3,2 s statt 2 … 32 s
  const { engine, job } = await slowJob('ro-dauer', 'dauer.bin');
  try {
    await waitFor(() => engine.history.length === 1, 60_000, 'Job abgeschlossen statt zu hängen');
    const h = engine.history[0];
    assert.equal(h.status, 'failed', h.message);
    assert.match(h.message, / – dauer\.bin: konnte nicht fertiggestellt werden: .*(EACCES|permission)/i);
    const lines = logLines(engine, /konnte nicht fertiggestellt werden/);
    assert.deepEqual(lines.map((l) => l.level), ['warn', 'error', 'error'], 'Warnung beim ersten Fehler, Fehler nach dem letzten Versuch, Abschlusszeile');
    assert.match(lines[0].msg, /dauer\.bin: konnte nicht fertiggestellt werden: .+ – neuer Versuch in 1 s$/);
    assert.match(lines[1].msg, /dauer\.bin: konnte nicht fertiggestellt werden: [^–]+$/);
    assert.equal(job.files[0].completeError !== null, true);
  } finally {
    delete process.env.NEOBINZ_TEST_FAST;
    try { chmodSync(job.dir, 0o755); } catch { /* weg */ }
    await engine.stop();
  }
});

// ---------------------------------------------------------------- Nachtrag A

test('A1: ungültige Message-ID → sofort wie 430 (FAILED), Verbindung bleibt, Server nicht gesperrt', async () => {
  const data = randomBytes(200_000);
  const rel = makeTestRelease([{ name: 'id.bin', data }], { segmentSize: 50_000 });
  const srv = await startMockNntp({ articles: rel.articles, username: 'u', password: 'p', port: await port() });
  mocks.push(srv);
  const engine = new Engine(makeCfg('badid', [{ port: srv.port, connections: 1 }]));
  await engine.start();
  try {
    // Leerzeichen in der ersten Message-ID (der Parser nimmt sie an)
    const xml = rel.nzbXml.replace(/(<segment[^>]*>)([^<]+)(<\/segment>)/, (_m, a, id, c) => `${a}bad ${id}${c}`);
    await engine.addNzb(xml, 'Kaputte Id.nzb');
    await waitFor(() => engine.history.length === 1, 20_000, 'Job abgeschlossen');
    const h = engine.history[0];
    assert.equal(h.status, 'failed', h.message);
    assert.match(h.message, /unvollständig: 1 Artikel fehlen bzw\. fehlerhaft/);
    assert.equal(srv.stats.connections, 1, 'Verbindung blieb erhalten');
    assert.equal(srv.stats.bodyRequests, rel.articles.size - 1, 'ungültige ID wird nicht gesendet');
    assert.equal(engine.servers[0].errors, 0, 'kein Server-/Artikelfehler gezählt');
    assert.equal(engine.servers[0].backoffMs, 0, 'Server nicht gesperrt');
    assert.equal(logLines(engine, /neuer Versuch in/).length, 0);
  } finally {
    await engine.stop();
  }
});

/** Job anlegen (Server ohne Verbindung, pausiert), stoppen und die erste Datei in queue.json verändern. */
async function savedJob(sub: string, edit: (f: any, job: any) => void) {
  const data = randomBytes(80_000);
  const rel = makeTestRelease([{ name: 'fertig.bin', data }], { segmentSize: 50_000 });
  const e1 = new Engine(makeCfg(sub, []));
  await e1.start();
  await e1.addNzb(rel.nzbXml, `${sub}.nzb`);
  const dir = e1.jobs[0].dir;
  await e1.stop();
  const qp = join(home, sub, 'data', 'queue.json');
  const q = JSON.parse(readFileSync(qp, 'utf8'));
  const f = q.jobs[0].files[0];
  f.finished = true;
  f.finalName = null;
  f.yencName = 'fertig.bin';
  f.fileSize = data.length;
  f.status = Buffer.from([2, 2]).toString('base64');
  edit(f, q.jobs[0]);
  writeFileSync(qp, JSON.stringify(q));
  mkdirSync(dir, { recursive: true });
  return { data, dir };
}

test('A4: fertig ohne finalName, Teildatei fehlt, fertige Datei mit richtiger Größe da → wird übernommen', async () => {
  const { data, dir } = await savedJob('a4-da', () => {});
  writeFileSync(join(dir, 'fertig.bin'), data);
  const e2 = new Engine(makeCfg('a4-da', []));
  await e2.start();
  try {
    await waitFor(() => e2.history.length === 1, 20_000, 'Job abgeschlossen');
    const h = e2.history[0];
    assert.equal(h.status, 'done', h.message + '\n' + h.log.join('\n'));
    assert.ok(readFileSync(join(h.path, 'fertig.bin')).equals(data));
  } finally {
    await e2.stop();
  }
});

test('A4: fertig ohne finalName, Teildatei und fertige Datei fehlen → „Teildatei fehlt“, ohne Wiederholungen', async () => {
  await savedJob('a4-weg', () => {});
  const e2 = new Engine(makeCfg('a4-weg', []));
  await e2.start();
  try {
    await waitFor(() => e2.history.length === 1, 20_000, 'Job abgeschlossen statt neu zu laden bzw. zu hängen');
    const h = e2.history[0];
    assert.equal(h.status, 'failed', h.message);
    assert.match(h.message, / – fertig\.bin: konnte nicht fertiggestellt werden: Teildatei fehlt$/);
    assert.equal(logLines(e2, /neuer Versuch in/).length, 0, 'keine 5 Wiederholungen');
  } finally {
    await e2.stop();
  }
});

test('A6: releaseSegment ohne zuständigen Server → FAILED (mit aktiviertem Server), sonst PENDING', async () => {
  const rel = makeTestRelease([{ name: 'r.bin', data: randomBytes(100_000) }], { segmentSize: 50_000 });
  const engine = new Engine(makeCfg('release', [{ port: await port() }]));
  await engine.start();
  try {
    engine.setPaused(true); // keine Worker-Aufgaben
    await engine.addNzb(rel.nzbXml, 'Zurueck.nzb');
    const job = engine.jobs[0];
    const f = job.files[0];
    f.tried[0] = engine.servers[0].bit; // der einzige Server hatte ihn nicht
    engine.releaseSegment(engine.claim(job, f, 0));
    assert.equal(f.status[0], 3, 'FAILED');
    assert.equal(f.segFailed, 1);
    // gar kein aktivierter Server: Segment wartet
    engine.servers[0].usable = false;
    f.tried[1] = engine.servers[0].bit;
    engine.releaseSegment(engine.claim(job, f, 1));
    assert.equal(f.status[1], 0, 'PENDING');
    assert.equal(f.segFailed, 1);
  } finally {
    await engine.stop();
  }
});

test('A8: Backup seit „30 min“ (Testmodus 3 s) nicht erreichbar, Hauptserver lädt → Artikel FAILED, Job endet', async () => {
  process.env.NEOBINZ_TEST_FAST = '1';
  const data = randomBytes(80 * 5_000); // Hauptserver ist ~12 s beschäftigt, Ausfall greift nach 3–7 s
  const rel = makeTestRelease([{ name: 'weg.bin', data }], { segmentSize: 5_000 });
  const partial = new Map(rel.articles);
  partial.delete([...rel.articles.keys()][0]);
  const primary = await startMockNntp({ articles: partial, username: 'u', password: 'p', latencyMs: 150, port: await port() });
  mocks.push(primary);
  const deadPort = await port();
  const engine = new Engine(makeCfg('down', [{ port: primary.port, priority: 0, connections: 1 }, { port: deadPort, priority: 1, name: 'B' }]));
  await engine.start();
  try {
    await engine.addNzb(rel.nzbXml, 'Ausgefallen.nzb');
    await waitFor(() => engine.history.length === 1, 60_000, 'Job abgeschlossen statt zu hängen');
    const h = engine.history[0];
    assert.equal(h.status, 'failed', h.message);
    assert.match(h.message, /unvollständig: 1 Artikel fehlen bzw\. fehlerhaft/);
    const w = logLines(engine, /nicht nutzbar/);
    assert.deepEqual(w.map((l) => `${l.level} ${l.msg}`), ['warn Server B: seit 30 min nicht nutzbar – wird für fehlende Artikel übersprungen']);
  } finally {
    delete process.env.NEOBINZ_TEST_FAST;
    await engine.stop();
  }
});

test('A8: Hauptserver hat alles andere geliefert und ist untätig, Backup tot → Job endet „failed“, genau eine Warnung', async () => {
  process.env.NEOBINZ_TEST_FAST = '1';
  const data = randomBytes(200_000);
  const rel = makeTestRelease([{ name: 'leer.bin', data }], { segmentSize: 50_000 });
  const partial = new Map(rel.articles);
  partial.delete([...rel.articles.keys()][0]);
  const primary = await startMockNntp({ articles: partial, username: 'u', password: 'p', port: await port() });
  mocks.push(primary);
  const deadPort = await port();
  const engine = new Engine(makeCfg('down-idle', [{ port: primary.port, priority: 0 }, { port: deadPort, priority: 1, name: 'B' }]));
  await engine.start();
  try {
    await engine.addNzb(rel.nzbXml, 'Untaetig.nzb');
    // Hauptserver ist nach Bruchteilen einer Sekunde fertig; danach antwortet nur noch das tote Backup
    await waitFor(() => primary.stats.bodyRequests >= rel.articles.size, 10_000, 'Hauptserver fertig');
    await waitFor(() => engine.history.length === 1, 30_000, 'Job abgeschlossen statt zu hängen');
    const h = engine.history[0];
    assert.equal(h.status, 'failed', h.message);
    assert.match(h.message, /unvollständig: 1 Artikel fehlen bzw\. fehlerhaft/);
    const w = logLines(engine, /nicht nutzbar/);
    assert.deepEqual(w.map((l) => `${l.level} ${l.msg}`), ['warn Server B: seit 30 min nicht nutzbar – wird für fehlende Artikel übersprungen']);
  } finally {
    delete process.env.NEOBINZ_TEST_FAST;
    await engine.stop();
  }
});

test('A8: alle Server nicht erreichbar → nur warten, kein Artikel FAILED, keine „nicht nutzbar“-Meldung', async () => {
  process.env.NEOBINZ_TEST_FAST = '1';
  const rel = makeTestRelease([{ name: 'alle.bin', data: randomBytes(100_000) }], { segmentSize: 50_000 });
  const engine = new Engine(makeCfg('alldown', [{ port: await port(), priority: 0 }, { port: await port(), priority: 1 }]));
  await engine.start();
  try {
    await engine.addNzb(rel.nzbXml, 'Alle weg.nzb');
    const t0 = Date.now();
    while (Date.now() - t0 < 8_000) {
      assert.equal(failedSegments(engine), 0);
      await sleep(200);
    }
    assert.equal(engine.history.length, 0);
    assert.equal(logLines(engine, /nicht nutzbar/).length, 0);
  } finally {
    delete process.env.NEOBINZ_TEST_FAST;
    await engine.stop();
  }
});

test('A9: Server trennt bei einem Artikel nach BODY vor der Statuszeile → Artikelfehler, nach 4 Versuchen FAILED', async () => {
  const data = randomBytes(300_000);
  const rel = makeTestRelease([{ name: 'trennt.bin', data }], { segmentSize: 50_000 });
  const ids = [...rel.articles.keys()];
  const srv = await startMockNntp({ articles: rel.articles, username: 'u', password: 'p', dropOnBodyIds: new Set([ids[3]]), port: await port() });
  mocks.push(srv);
  const engine = new Engine(makeCfg('dropbody', [{ port: srv.port, connections: 1 }]));
  await engine.start();
  try {
    await engine.addNzb(rel.nzbXml, 'Trennt.nzb');
    await waitFor(() => engine.history.length === 1, 30_000, 'Job abgeschlossen statt Endlosschleife');
    const h = engine.history[0];
    assert.equal(h.status, 'failed', h.message);
    assert.match(h.message, /unvollständig: 1 Artikel fehlen bzw\. fehlerhaft/);
    assert.equal(srv.stats.bodyRequests, ids.length - 1 + 4, 'vier Versuche für den Artikel');
    assert.equal(logLines(engine, /neuer Versuch in/).length, 0, 'Server wird nicht gesperrt');
  } finally {
    await engine.stop();
  }
});
