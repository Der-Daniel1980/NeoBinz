// Regressionstests 0.6.1: Kürzen von Namen nach Byte (M5), Aufräumen nur eigener Dateien (K2/H4),
// überwachter Ordner genau einmal (H1/BUG-001), Speichern mit Wiederholung (H2/BUG-002),
// keine Geheimnisse im Protokoll (H6), Datei-Handles beim Löschen (M1/BUG-003).
// Ports nur aus 7050–7099 (fehlerfaelle.test.ts nutzt 7000–7049).
import { fileURLToPath } from 'node:url';
import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';
import {
  mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, readdirSync, chmodSync, utimesSync, readlinkSync, statSync, renameSync, rmSync,
  linkSync, copyFileSync, symlinkSync, promises as fsp,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, basename } from 'node:path';
import { randomBytes } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';

const home = mkdtempSync(join(tmpdir(), 'neobinz-robust-'));
process.env.NEOBINZ_HOME = join(home, 'data');

const { Engine } = await import('../src/engine.ts');
const { defaultConfig, normalizeServer, writeJsonAtomic, removeStaleTmpFiles } = await import('../src/config.ts');
const { sanitizeFilename, truncateUtf8, redactSecrets } = await import('../src/util.ts');
const { startMockNntp } = await import('./helpers/mock-nntp.ts');
const { makeTestRelease } = await import('./helpers/make-nzb.ts');
const { freePortIn } = await import('./helpers/ports.ts');

type EngineT = InstanceType<typeof Engine>;
const port = () => freePortIn(7050, 7099);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const ROOT = fileURLToPath(new URL('..', import.meta.url));

const PAR2 = process.env.NEOBINZ_TEST_PAR2 ?? (process.platform === 'win32' ? join(ROOT, 'tools', 'par2', 'par2.exe') : 'par2');
const hasPar2 = existsSync(PAR2) || spawnSync(PAR2, ['-V']).status === 0;
const SEVENZIP = process.env.NEOBINZ_TEST_7Z ?? (process.platform === 'win32' ? 'C:\\Program Files\\7-Zip\\7z.exe' : '7z');
const has7z = existsSync(SEVENZIP) || spawnSync(SEVENZIP, []).status === 0;
const isRoot = typeof process.getuid === 'function' && process.getuid() === 0;
/** Schreibschutz per chmod wirkt nicht als root und nicht bei Ordnern unter Windows. */
const noChmod = isRoot || process.platform === 'win32';

const mocks: Array<{ close(): Promise<void> }> = [];
const readOnly: string[] = [];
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

function makeCfg(sub: string, nntpPort: number | null) {
  process.env.NEOBINZ_HOME = join(home, sub, 'data');
  mkdirSync(join(home, sub, 'data', 'nzb'), { recursive: true });
  const cfg = defaultConfig();
  cfg.downloadDir = join(home, sub, 'inc');
  cfg.completeDir = join(home, sub, 'done');
  cfg.minFreeSpaceMB = 0;
  cfg.tools.par2 = hasPar2 ? PAR2 : '';
  cfg.tools.sevenZip = has7z ? SEVENZIP : '';
  cfg.servers = nntpPort === null ? [] : [normalizeServer({ name: 'S', host: '127.0.0.1', port: nntpPort, ssl: false, connections: 2, priority: 0, username: 'u', password: 'p' })];
  mkdirSync(cfg.downloadDir, { recursive: true });
  return cfg;
}
const logLines = (e: EngineT, re: RegExp) => e.logs.filter((l) => re.test(l.msg));

/** Ablegen unter Zielnamen, die auf `match` passen, scheitert (Hardlink und Kopie), solange `fn` läuft. */
async function blockArchive<T>(match: RegExp, fn: () => Promise<T>): Promise<T> {
  const { link, copyFile } = fsp;
  const fail = () => Object.assign(new Error('simulierter E/A-Fehler'), { code: 'EIO' });
  (fsp as any).link = async (a: any, b: any) => { if (match.test(String(b))) throw fail(); return link(a, b); };
  (fsp as any).copyFile = async (a: any, b: any, m?: any) => { if (match.test(String(b))) throw fail(); return copyFile(a, b, m); };
  try { return await fn(); } finally { (fsp as any).link = link; (fsp as any).copyFile = copyFile; }
}

function tree(d: string): string[] {
  const out: string[] = [];
  for (const n of readdirSync(d).sort()) {
    const p = join(d, n);
    if (statSync(p).isDirectory()) out.push(`${n}/`, ...tree(p).map((x) => `${n}/${x}`));
    else out.push(n);
  }
  return out;
}

// ---------------------------------------------------------------- M5: Namen nach Byte kürzen

describe('M5: sanitizeFilename kürzt auf 240 Byte UTF-8', () => {
  test('Umlaute: Endung bleibt, Ergebnis ≤ 240 Byte', () => {
    const r = sanitizeFilename('ä'.repeat(130) + '.mkv');
    assert.equal(r, 'ä'.repeat(118) + '.mkv');
    assert.equal(Buffer.byteLength(r), 240);
  });
  test('Emoji: keine zerteilten Surrogatpaare', () => {
    const r = sanitizeFilename('😀'.repeat(100) + '.mkv');
    assert.equal(r, '😀'.repeat(59) + '.mkv');
    assert.ok(r.isWellFormed());
    assert.ok(Buffer.byteLength(r) <= 240);
    // über 200 Zeichen: Kürzen nach Codepoints, nicht nach UTF-16-Einheiten
    const r2 = sanitizeFilename('a' + '😀'.repeat(250));
    assert.ok(r2.isWellFormed(), 'kein halbes Surrogatpaar');
    assert.equal(r2, 'a' + '😀'.repeat(59));
    const r3 = sanitizeFilename('a'.repeat(239) + '😀' + '.txt');
    assert.equal(r3, 'a'.repeat(196) + '.txt'); // erst 200 Zeichen (Endung bleibt), dann passt es in 240 Byte
  });
  test('Endung über 16 Byte wird nicht gesondert erhalten', () => {
    const r = sanitizeFilename('ä'.repeat(110) + '.' + 'ü'.repeat(10));
    assert.ok(Buffer.byteLength(r) <= 240);
    assert.equal(r, 'ä'.repeat(110) + '.' + 'ü'.repeat(9));
  });
  test('kurze Namen bleiben unverändert', () => {
    assert.equal(sanitizeFilename('Film.2023.mkv'), 'Film.2023.mkv');
    assert.equal(sanitizeFilename('ä'.repeat(120)), 'ä'.repeat(120));
  });
  test('A10: nach dem Kürzen ohne Endung keine abschließenden Punkte/Leerzeichen', () => {
    assert.equal(sanitizeFilename('a'.repeat(199) + ' ' + 'b'.repeat(10)), 'a'.repeat(199)); // 200 Zeichen → „a…a “ → Leerzeichen weg
    assert.equal(sanitizeFilename('a'.repeat(199) + '.' + 'b'.repeat(20)), 'a'.repeat(199)); // Endung zu lang → „a…a.“ → Punkt weg
    assert.equal(sanitizeFilename('ä'.repeat(119) + ' .' + 'x'.repeat(30)), 'ä'.repeat(119)); // 240 Byte → „ä…ä “ → Leerzeichen weg
    assert.equal(sanitizeFilename('ä'.repeat(130) + '.mkv'), 'ä'.repeat(118) + '.mkv'); // mit Endung unverändert
  });
  test('truncateUtf8 kürzt nur an Zeichengrenzen', () => {
    assert.equal(truncateUtf8('aä', 2), 'a');
    assert.equal(truncateUtf8('😀😀', 7), '😀');
    assert.equal(truncateUtf8('😀😀', 8), '😀😀');
    assert.equal(truncateUtf8('abc', 0), '');
  });
});

// ---------------------------------------------------------------- H6: Geheimnisse im Protokoll

describe('H6: redactSecrets', () => {
  test('maskiert Schlüssel und Passwörter in Lognachrichten', () => {
    assert.equal(redactSecrets('GET /api?mode=addurl&apikey=abc123&name=x'), 'GET /api?mode=addurl&apikey=********&name=x');
    assert.equal(redactSecrets('http://idx/get?api_key=K&nzbkey=N&password=P&pass=Q&key=R&token=T'),
      'http://idx/get?api_key=********&nzbkey=********&password=********&pass=********&key=********&token=********');
    assert.equal(redactSecrets('APIKEY=GROSS'), 'APIKEY=********');
    assert.equal(redactSecrets('nichts geheim'), 'nichts geheim');
  });
  test('A10: nur mit Wortgrenze davor (monkey=… bleibt), Wert endet an & Leerzeichen < > " \'', () => {
    assert.equal(redactSecrets('monkey=banane&key=geheim'), 'monkey=banane&key=********');
    assert.equal(redactSecrets('x"token=abc"y'), 'x"token=********"y');
    assert.equal(redactSecrets('<pass=abc>'), '<pass=********>');
    assert.equal(redactSecrets("'password=abc' rest"), "'password=********' rest");
  });
});

test('H6: fehlschlagendes addurl schreibt weder den eigenen noch den fremden Schlüssel ins Protokoll', async () => {
  const data = join(home, 'h6', 'data');
  mkdirSync(data, { recursive: true });
  const uiPort = await port();
  const apiKey = 'GEHEIMschluessel0123456789';
  writeFileSync(join(data, 'config.json'), JSON.stringify({
    downloadDir: join(home, 'h6', 'inc'), completeDir: join(home, 'h6', 'done'), servers: [],
    ui: { port: uiPort, openWindow: false, apiKey },
  }));
  const proc = spawn(process.execPath, [join(ROOT, 'src', 'main.ts'), '--no-window', '--data', data, '--port', String(uiPort)], { stdio: 'ignore' });
  const base = `http://127.0.0.1:${uiPort}`;
  try {
    const t0 = Date.now();
    for (;;) {
      try { if ((await fetch(`${base}/api/ping`)).ok) break; } catch { /* startet noch */ }
      if (Date.now() - t0 > 20_000) throw new Error('NeoBinz startet nicht');
      await sleep(100);
    }
    const r = await fetch(`${base}/api?mode=addurl&apikey=${apiKey}&name=http://127.0.0.1:1/x?apikey=FREMD`);
    assert.ok(r.status >= 400, `Status ${r.status}`);
    const logFile = join(data, 'neobinz.log');
    await waitFor(() => existsSync(logFile) && /Download der NZB fehlgeschlagen/.test(readFileSync(logFile, 'utf8')), 10_000, 'Fehler im Protokoll');
    const apiLog = await (await fetch(`${base}/api/log`, { headers: { 'X-NeoBinz': '1' } })).text();
    const fileLog = readFileSync(logFile, 'utf8');
    for (const [what, text] of [['/api/log', apiLog], ['neobinz.log', fileLog]]) {
      assert.ok(!text.includes(apiKey), `${what} enthält den API-Schlüssel`);
      assert.ok(!text.includes('FREMD'), `${what} enthält den fremden Schlüssel`);
    }
    assert.match(fileLog, /HTTP GET \/api: Download der NZB fehlgeschlagen/);
  } finally {
    await fetch(`${base}/api/shutdown`, { method: 'POST', headers: { 'X-NeoBinz': '1' } }).catch(() => {});
    const t0 = Date.now();
    while (proc.exitCode === null && Date.now() - t0 < 10_000) await sleep(100);
    if (proc.exitCode === null) proc.kill();
  }
});

// ---------------------------------------------------------------- H2: atomar speichern

describe('H2: writeJsonAtomic', () => {
  test('normal: neue Datei, alte als .bak, keine .tmp', async () => {
    const d = mkdtempSync(join(home, 'wja-'));
    const p = join(d, 'queue.json');
    await writeJsonAtomic(p, { n: 1 });
    await writeJsonAtomic(p, { n: 2 });
    assert.deepEqual(JSON.parse(readFileSync(p, 'utf8')), { n: 2 });
    assert.deepEqual(JSON.parse(readFileSync(p + '.bak', 'utf8')), { n: 1 });
    assert.deepEqual(readdirSync(d).filter((n) => n.endsWith('.tmp')), []);
  });
  test('nach einem fehlgeschlagenen Schreiben bleibt keine .tmp-Datei übrig, die Datei bleibt erhalten', async () => {
    const d = mkdtempSync(join(home, 'wja-'));
    const p = join(d, 'queue.json');
    await writeJsonAtomic(p, { n: 1 });
    // .bak ist ein nicht leerer Ordner → „Datei → .bak“ schlägt fehl, nachdem tmp schon geschrieben ist
    mkdirSync(join(d, 'queue.json.bak', 'x'), { recursive: true });
    await assert.rejects(writeJsonAtomic(p, { n: 2 }));
    assert.deepEqual(readdirSync(d).filter((n) => n.endsWith('.tmp')), []);
    assert.deepEqual(JSON.parse(readFileSync(p, 'utf8')), { n: 1 });
  });
  test('schreibgeschützter Ordner: Fehler, keine .tmp', { skip: noChmod && 'chmod wirkt hier nicht (root bzw. Windows)' }, async () => {
    const d = mkdtempSync(join(home, 'wja-'));
    const p = join(d, 'queue.json');
    await writeJsonAtomic(p, { n: 1 });
    chmodSync(d, 0o555);
    readOnly.push(d);
    try {
      await assert.rejects(writeJsonAtomic(p, { n: 2 }));
    } finally {
      chmodSync(d, 0o755);
    }
    assert.deepEqual(readdirSync(d).filter((n) => n.endsWith('.tmp')), []);
    assert.deepEqual(JSON.parse(readFileSync(p, 'utf8')), { n: 1 });
  });
  test('Start räumt alte <name>.json.<pid>.<seq>.tmp auf', async () => {
    const d = mkdtempSync(join(home, 'tmp-'));
    writeFileSync(join(d, 'queue.json.999999.3.tmp'), '{');
    writeFileSync(join(d, `history.json.${process.pid}.7.tmp`), '{'); // eigener Prozess: könnte gerade geschrieben werden
    writeFileSync(join(d, 'anders.tmp'), 'x');
    writeFileSync(join(d, 'queue.json'), '{}');
    assert.equal(await removeStaleTmpFiles(d), 1);
    assert.deepEqual(readdirSync(d).sort(), ['anders.tmp', `history.json.${process.pid}.7.tmp`, 'queue.json']);
  });
});

describe('A2: .bak statt fehlender/kaputter Datei', () => {
  test('config.json fehlt, .bak da → .bak wird geladen und es ist kein „erster Start“', async () => {
    const { loadConfig, isFirstRun, configPath } = await import('../src/config.ts');
    process.env.NEOBINZ_HOME = join(home, 'a2-cfg', 'data');
    mkdirSync(process.env.NEOBINZ_HOME, { recursive: true });
    assert.equal(isFirstRun(), true, 'leerer Datenordner = erster Start');
    const c = defaultConfig();
    c.downloadDir = '/irgendwo/aus/der/sicherung';
    writeFileSync(configPath() + '.bak', JSON.stringify(c));
    assert.equal(isFirstRun(), false, 'nur .bak da: kein erster Start (kein Alt.Binz-Import)');
    assert.equal((await loadConfig()).downloadDir, '/irgendwo/aus/der/sicherung');
    writeFileSync(configPath(), '{ kaputt');
    assert.equal(isFirstRun(), false);
    assert.equal((await loadConfig()).downloadDir, '/irgendwo/aus/der/sicherung', 'kaputte config.json → .bak');
  });

  test('queue.json kaputt und history.json fehlt, .bak da → Warteschlange und Verlauf kommen aus .bak', async () => {
    const cfg = makeCfg('a2-queue', null);
    const data = process.env.NEOBINZ_HOME!;
    const rel = makeTestRelease([{ name: 'q.bin', data: randomBytes(5000) }]);
    const e1 = new Engine(cfg);
    await e1.start();
    await e1.setPaused(true);
    await e1.addNzb(rel.nzbXml, 'Sicherung.nzb');
    e1.history.push({ id: 'h1', name: 'Alt', status: 'done', sizeBytes: 1, completedAt: 1, durationSec: 1, path: null, message: 'm', log: [] } as any);
    await e1.stop();
    const q = readFileSync(join(data, 'queue.json'), 'utf8');
    const h = readFileSync(join(data, 'history.json'), 'utf8');
    writeFileSync(join(data, 'queue.json.bak'), q);
    writeFileSync(join(data, 'queue.json'), '{ abgeschnitten');
    writeFileSync(join(data, 'history.json.bak'), h);
    rmSync(join(data, 'history.json'));
    const e2 = new Engine(cfg);
    await e2.start();
    try {
      assert.deepEqual(e2.jobs.map((j) => j.name), ['Sicherung']);
      assert.deepEqual(e2.history.map((x) => x.id), ['h1']);
    } finally {
      await e2.stop();
    }
  });
});

test('H2: Datenordner schreibgeschützt, Pause, Rechte zurück → spätestens nach 10 s steht paused=true in queue.json', { skip: noChmod && 'chmod wirkt hier nicht (root bzw. Windows)' }, async () => {
  const cfg = makeCfg('save', null);
  const data = join(home, 'save', 'data');
  const engine = new Engine(cfg);
  await engine.start();
  try {
    const rel = makeTestRelease([{ name: 'a.bin', data: randomBytes(1000) }]);
    await engine.addNzb(rel.nzbXml, 'Speichern.nzb');
    const q = () => { try { return JSON.parse(readFileSync(join(data, 'queue.json'), 'utf8')); } catch { return null; } };
    await waitFor(() => q()?.jobs?.length === 1, 10_000, 'Job gespeichert');
    assert.equal(q().paused, false);
    chmodSync(data, 0o555);
    readOnly.push(data);
    engine.setPaused(true);
    await waitFor(() => logLines(engine, /^Speichern fehlgeschlagen: /).length > 0, 10_000, 'Speicherfehler');
    chmodSync(data, 0o755);
    const t0 = Date.now();
    await waitFor(() => q()?.paused === true, 10_000, 'paused=true gespeichert');
    assert.ok(Date.now() - t0 <= 10_000);
    await waitFor(() => logLines(engine, /^Speichern wieder möglich \(nach \d+ Fehlversuchen\)$/).length === 1, 5_000, 'Erholung protokolliert');
    assert.equal(logLines(engine, /^Speichern fehlgeschlagen: /).length, 1, 'nur der erste Fehler wird protokolliert');
    assert.deepEqual(readdirSync(data).filter((n) => n.endsWith('.tmp')), [], 'keine .tmp-Reste');
  } finally {
    chmodSync(data, 0o755);
    await engine.stop();
  }
});

// ---------------------------------------------------------------- H1: überwachter Ordner

describe('H1: überwachter Ordner – einmal und nur einmal', () => {
  const nzb = makeTestRelease([{ name: 'test.bin', data: randomBytes(1000) }]).nzbXml;
  let n = 0;
  function setup(): { engine: EngineT; watch: string; make: () => EngineT } {
    const sub = `watch${++n}`;
    const make = () => {
      const cfg = makeCfg(sub, null);
      cfg.watchDir = join(home, sub, 'watch');
      return new Engine(cfg); // ohne start(): Durchgänge werden im Test direkt ausgelöst (keine Zeitgeber)
    };
    const engine = make();
    const watch = engine.cfg.watchDir;
    mkdirSync(watch, { recursive: true });
    const p = join(watch, 'test.nzb');
    writeFileSync(p, nzb);
    const old = new Date(Date.now() - 10_000);
    utimesSync(p, old, old);
    return { engine, watch, make };
  }

  test('0.6.2: lange Namen, Kollision und dauerhafte Übernahme im selben Durchgang', async () => {
    const { engine, watch, make } = setup();
    const old = join(watch, 'test.nzb.hinzugefuegt');
    writeFileSync(old, 'bestehend');
    const long = join(watch, 'ä'.repeat(120) + '.nzb');
    writeFileSync(long, nzb);
    utimesSync(long, 1, 1);
    await engine.scanWatchDir();
    assert.equal(readFileSync(old, 'utf8'), 'bestehend');
    assert.ok(existsSync(old + '.1'));
    assert.equal(existsSync(long), false);
    const again = make();
    await again.loadState();
    await again.scanWatchDir();
    assert.equal(again.jobs.length, 2);
  });

  test('0.6.2: Abbruch nach Queue-Speicherung, vor Umbenennen', async () => {
    const { engine, watch, make } = setup();
    const finish = engine.saveNow.bind(engine);
    engine.saveNow = async () => { await finish(); return false; };
    await engine.scanWatchDir();
    assert.ok(existsSync(join(watch, 'test.nzb.wird-hinzugefuegt')));
    const again = make();
    await again.loadState();
    await again.scanWatchDir();
    assert.equal(again.jobs.length, 1);
    assert.ok(existsSync(join(watch, 'test.nzb.hinzugefuegt')));
    assert.equal(existsSync(join(watch, 'test.nzb.wird-hinzugefuegt')), false);
  });

  test('Verzeichnis test.nzb.hinzugefuegt blockiert das Umbenennen → Ausweichname .hinzugefuegt.1, genau ein Import (auch nach Neustart)', async () => {
    const { engine, watch, make } = setup();
    mkdirSync(join(watch, 'test.nzb.hinzugefuegt'));
    for (let i = 0; i < 3; i++) await engine.scanWatchDir();
    assert.equal(engine.jobs.length, 1, 'genau ein Import');
    assert.deepEqual(readdirSync(watch).sort(), ['test.nzb.hinzugefuegt', 'test.nzb.hinzugefuegt.1']);
    assert.equal(engine.logs.filter((l) => l.level !== 'info').length, 0, JSON.stringify(engine.logs));
    const again = make();
    await again.scanWatchDir();
    assert.equal(again.jobs.length, 0, 'Neustart importiert nichts erneut');
  });

  test('A3: Archivieren scheitert → watch-imported.json, Neustart importiert nicht erneut', async () => {
    const { engine, watch, make } = setup();
    await blockArchive(/\.hinzugefuegt/, async () => { for (let i = 0; i < 3; i++) await engine.scanWatchDir(); });
    assert.equal(engine.jobs.length, 1, 'genau ein Import');
    assert.ok(existsSync(join(watch, 'test.nzb.wird-hinzugefuegt')));
    assert.equal(logLines(engine, /^Überwachter Ordner: test\.nzb: übernommen, aber nicht umbenannt \(.+\) – bleibt als test\.nzb\.wird-hinzugefuegt liegen$/).length, 1);
    const list = JSON.parse(readFileSync(join(process.env.NEOBINZ_HOME!, 'watch-imported.json'), 'utf8'));
    const st = statSync(join(watch, 'test.nzb.wird-hinzugefuegt'), { bigint: true });
    assert.deepEqual(list, [{ path: join(watch, 'test.nzb.wird-hinzugefuegt'), size: Number(st.size), mtime: Number(st.mtimeNs / 1_000_000n) }]);
    // Neustart: die übrig gebliebene .wird-hinzugefuegt-Datei steht in der Liste → kein zweiter Import
    const again = make();
    await again.scanWatchDir();
    await again.scanWatchDir();
    assert.equal(again.jobs.length, 0, 'Neustart importiert nichts erneut');
    // andere Größe/mtime (z. B. neue Datei gleichen Namens) → wird wieder übernommen
    writeFileSync(join(watch, 'test.nzb.wird-hinzugefuegt'), nzb + '\n');
    const third = make();
    await third.scanWatchDir();
    assert.equal(third.jobs.length, 1, 'geänderte Datei wird übernommen');
  });

  test('0.7.2: 205 offene Markierungen überstehen Neustart ohne Doppelimport', async () => {
    const { engine, watch, make } = setup();
    for (let i = 1; i < 205; i++) {
      const path = join(watch, i + '.nzb');
      writeFileSync(path, nzb);
      utimesSync(path, 1, 1);
    }
    await blockArchive(/\.hinzugefuegt/, () => engine.scanWatchDir());
    assert.equal((await engine.loadWatchImported()).length, 205);
    await engine.saveNow();
    const again = make();
    await again.loadState();
    await again.scanWatchDir();
    assert.equal(again.jobs.length, 205);
  });

  test('0.7.2: blockierte Ersatzquittung bleibt in der Warteschlange', async () => {
    const { engine, watch, make } = setup();
    const index = join(process.env.NEOBINZ_HOME!, 'watch-imported.json');
    writeFileSync(index, '[]');
    mkdirSync(index + '.bak');
    try {
      await blockArchive(/\.hinzugefuegt/, () => engine.scanWatchDir());
      assert.equal(engine.watchPending.length, 1);
      await engine.saveNow();
    } finally { rmSync(index + '.bak', { recursive: true, force: true }); }
    const again = make();
    await again.loadState();
    await again.scanWatchDir();
    assert.equal(again.jobs.length, 1);
    assert.ok(existsSync(join(watch, 'test.nzb.hinzugefuegt')));
    assert.equal(again.watchPending.length, 0);
  });

  /** watch-imported.json lässt sich nicht speichern (die Sicherung `.bak` ist ein Ordner). */
  const blockIndex = () => {
    const index = join(process.env.NEOBINZ_HOME!, 'watch-imported.json');
    writeFileSync(index, '[]');
    mkdirSync(index + '.bak');
    return () => rmSync(index + '.bak', { recursive: true, force: true });
  };
  const readIndex = () => JSON.parse(readFileSync(join(process.env.NEOBINZ_HOME!, 'watch-imported.json'), 'utf8'));
  const archiveWarnings = (e: EngineT) => logLines(e, /^Überwachter Ordner: .+: übernommen, aber nicht umbenannt \(.+\) – bleibt als .+ liegen$/);

  test('0.7.3 D1: Markierung nicht abfragbar (Ordner 0444) → Quittung bleibt; nach Freigabe kein Doppelimport', { skip: noChmod && 'chmod wirkt hier nicht (root bzw. Windows)' }, async () => {
    const { engine, watch, make } = setup();
    const marker = join(watch, 'test.nzb.wird-hinzugefuegt');
    const unblock = blockIndex();
    try {
      await blockArchive(/\.hinzugefuegt/, () => engine.scanWatchDir());
      assert.equal(engine.watchPending.length, 1);
      await engine.saveNow();
    } finally { unblock(); }
    // Neustart: Ordner lesbar, aber nicht betretbar – lstat der Markierung scheitert mit EACCES
    const again = make();
    await again.loadState();
    chmodSync(watch, 0o444);
    readOnly.push(watch);
    try {
      await again.scanWatchDir();
      assert.equal(again.jobs.length, 1, 'kein erneuter Import');
      assert.equal(again.watchPending.length, 1, 'Quittung bleibt für den nächsten Versuch');
      assert.equal(again.watchRetryMs, 5_000);
      assert.deepEqual(readIndex(), [], 'kein Ersatznachweis für eine nicht abfragbare Markierung');
      await again.saveNow();
      assert.equal(readQueue().watchPending.length, 1);
      assert.deepEqual(notInfo(again), []);
    } finally { chmodSync(watch, 0o755); }
    assert.ok(existsSync(marker));
    // Freigabe, neuer Start: nur archivieren, nichts doppelt
    const third = make();
    await third.loadState();
    await third.scanWatchDir();
    assert.equal(third.jobs.length, 1, 'kein Doppelimport');
    assert.deepEqual(readdirSync(watch), ['test.nzb.hinzugefuegt']);
    assert.equal(third.watchPending.length, 0);
    await third.saveNow();
    const fourth = make();
    await fourth.loadState();
    await fourth.scanWatchDir();
    assert.equal(fourth.jobs.length, 1);
  });

  test('0.7.3 D1: Markierung wirklich weg oder keine Datei → Quittung entfernt; .neobinz-import als Symlink → Quittung bleibt', { skip: process.platform === 'win32' && 'Symlinks brauchen unter Windows Adminrechte' }, async () => {
    const { engine, watch } = setup();
    const long = 'ä'.repeat(120) + '.nzb';
    drop(watch, 'b.nzb', otherNzb(1));
    drop(watch, long, otherNzb(2));
    const unblock = blockIndex();
    // lange Namen kommen über einen versteckten tmp-Namen und rename ans Ziel: auch das muss hier scheitern
    const rename = fsp.rename;
    (fsp as any).rename = async (x: any, y: any) => {
      if (/\.hinzugefuegt$/.test(String(y)) && !String(y).endsWith('.wird-hinzugefuegt')) throw Object.assign(new Error('simulierter E/A-Fehler'), { code: 'EIO' });
      return rename(x, y);
    };
    try {
      await blockArchive(/\.hinzugefuegt/, () => engine.scanWatchDir());
      assert.equal(engine.watchPending.length, 3);
      // Markierung gelöscht bzw. durch einen Ordner ersetzt: beide Quittungen verschwinden ohne Meldung
      rmSync(join(watch, 'test.nzb.wird-hinzugefuegt'));
      rmSync(join(watch, 'b.nzb.wird-hinzugefuegt'));
      mkdirSync(join(watch, 'b.nzb.wird-hinzugefuegt'));
      // .neobinz-import ist inzwischen ein Symlink: nichts anfassen, Quittung behalten
      renameSync(join(watch, '.neobinz-import'), join(watch, 'echt'));
      symlinkSync(join(watch, 'echt'), join(watch, '.neobinz-import'));
      engine.watchRetryAt = 0;
      await blockArchive(/\.hinzugefuegt/, () => engine.scanWatchDir());
      assert.deepEqual(engine.watchPending.map((x) => basename(x.path)), [long]);
      assert.ok(existsSync(join(watch, 'echt', long)));
      // Symlink weg, Ordner fehlt: die Markierung ist wirklich weg (ENOENT)
      rmSync(join(watch, '.neobinz-import'));
      engine.watchRetryAt = 0;
      await engine.scanWatchDir();
      assert.equal(engine.watchPending.length, 0);
      assert.deepEqual(readIndex(), []);
    } finally { unblock(); (fsp as any).rename = rename; }
    assert.equal(engine.jobs.length, 3);
    assert.equal(archiveWarnings(engine).length, 3);
    assert.equal(notInfo(engine).length, 4, 'je Datei eine Warnung und eine zur Indexdatei');
  });

  test('0.7.3 D2: Dauerfehler → Abstand 5 s, 10 s, 20 s, 40 s, 60 s; queue.json wird nicht neu geschrieben; neue Datei und Fortschritt setzen zurück', async () => {
    const { engine, watch } = setup();
    const q = join(process.env.NEOBINZ_HOME!, 'queue.json');
    let passes = 0;
    const load = engine.loadWatchImported.bind(engine);
    engine.loadWatchImported = async () => { passes++; return load(); };
    const unblock = blockIndex();
    try {
      await blockArchive(/\.hinzugefuegt/, async () => {
        await engine.scanWatchDir();
        assert.equal(engine.watchPending.length, 1);
        assert.equal(engine.watchRetryMs, 5_000);
        const before = statSync(q, { bigint: true });
        let saves = 0;
        const real = engine.saveNow.bind(engine);
        engine.saveNow = async () => { saves++; return real(); };
        // vor Ablauf des Abstands: kein Archivier-Durchgang
        passes = 0;
        for (let i = 0; i < 3; i++) await engine.scanWatchDir();
        assert.equal(passes, 0, 'gedrosselt');
        assert.equal(engine.watchRetryMs, 5_000);
        // jeweils fällig: der Abstand verdoppelt sich bis höchstens 60 s
        for (const want of [10_000, 20_000, 40_000, 60_000, 60_000]) {
          engine.watchRetryAt = Date.now();
          const t0 = Date.now();
          await engine.scanWatchDir();
          assert.equal(engine.watchRetryMs, want);
          assert.ok(engine.watchRetryAt >= t0 + want && engine.watchRetryAt <= Date.now() + want, 'nächster Durchgang nach dem Abstand');
        }
        assert.equal(passes, 5);
        assert.equal(saves, 0, 'unveränderte Quittungen: kein Speichern');
        const after = statSync(q, { bigint: true });
        assert.equal(after.ino, before.ino, 'queue.json nicht ersetzt');
        assert.equal(after.mtimeNs, before.mtimeNs, 'queue.json nicht neu geschrieben');
        assert.equal(engine.watchPending.length, 1);
        assert.equal(logLines(engine, /watch-imported\.json nicht gespeichert \(.+\) – Quittungen bleiben in queue\.json\.$/).length, 1, 'eine Warnung zur Indexdatei');
        assert.equal(archiveWarnings(engine).length, 1, 'eine Warnung je Datei');
        // neue Datei: wird sofort übernommen und gespeichert, der Abstand beginnt wieder bei 5 s
        drop(watch, 'neu.nzb', otherNzb(1));
        await engine.scanWatchDir();
        assert.equal(engine.jobs.length, 2);
        assert.equal(passes, 7, 'ein Durchgang, dazu einmal Lesen vor dem Umbenennen der neuen Datei');
        assert.equal(saves, 1, 'neue Quittung gespeichert');
        assert.equal(readQueue().watchPending.length, 2);
        assert.equal(engine.watchRetryMs, 5_000);
        // Fortschritt (eine Markierung ist weg): Abstand zurück, der Rest wird im normalen Takt erneut versucht
        engine.watchRetryAt = Date.now();
        await engine.scanWatchDir();
        assert.equal(engine.watchRetryMs, 10_000);
        rmSync(join(watch, 'neu.nzb.wird-hinzugefuegt'));
        engine.watchRetryAt = Date.now();
        await engine.scanWatchDir();
        assert.equal(engine.watchPending.length, 1);
        assert.equal(engine.watchRetryMs, 0);
        assert.equal(engine.watchRetryAt, 0);
      });
    } finally { unblock(); }
    // Indexdatei wieder schreibbar: Ersatznachweis gespeichert, Quittung erledigt; ein weiterer Durchgang schreibt nichts
    await blockArchive(/\.hinzugefuegt/, () => engine.scanWatchDir());
    assert.equal(engine.watchPending.length, 0);
    assert.equal(readIndex().length, 1);
    const index = join(process.env.NEOBINZ_HOME!, 'watch-imported.json');
    const ino = statSync(index).ino;
    await engine.saveNow();
    const qino = statSync(q).ino;
    await engine.scanWatchDir();
    await engine.scanWatchDir();
    assert.equal(statSync(index).ino, ino);
    assert.equal(statSync(q).ino, qino);
  });

  test('0.7.3 D2: gleicher Ersatznachweis wird nicht erneut geschrieben', async () => {
    const { engine, watch, make } = setup();
    const real = crashAfterSave(engine);
    await engine.scanWatchDir(); // Quittung und Auftrag gespeichert, nichts archiviert
    engine.saveNow = real;
    const marker = join(watch, 'test.nzb.wird-hinzugefuegt');
    const st = statSync(marker, { bigint: true });
    const index = join(process.env.NEOBINZ_HOME!, 'watch-imported.json');
    // Absturz nach dem Schreiben des Nachweises, vor dem Entfernen der Quittung
    writeFileSync(index, JSON.stringify([{ path: marker, size: Number(st.size), mtime: Number(st.mtimeNs / 1_000_000n) }]));
    const ino = statSync(index).ino;
    await blockArchive(/\.hinzugefuegt/, () => engine.scanWatchDir());
    assert.equal(engine.watchPending.length, 0, 'Nachweis liegt schon vor: Quittung erledigt');
    assert.equal(statSync(index).ino, ino, 'watch-imported.json unverändert, nicht neu geschrieben');
    await engine.saveNow();
    const again = make();
    await again.loadState();
    await again.scanWatchDir();
    assert.equal(again.jobs.length, 1);
  });

  test('0.7.3 D3: watch-imported.json beim Start – fehlende Markierung entfernt, unveränderte archiviert, veränderte bleibt', async () => {
    const { engine, watch, make } = setup();
    for (const [i, n] of ['a.nzb', 'b.nzb', 'c.nzb'].entries()) drop(watch, n, otherNzb(i + 1));
    await blockArchive(/\.hinzugefuegt/, () => engine.scanWatchDir());
    assert.equal(engine.jobs.length, 4);
    assert.equal(engine.watchPending.length, 0);
    await engine.saveNow();
    const list = readIndex();
    assert.equal(list.length, 4);
    const entry = (n: string) => list.find((x: any) => x.path === join(watch, `${n}.wird-hinzugefuegt`));
    // a: Markierung vom Nutzer gelöscht; b: verändert; c und test: unverändert; dazu ein Eintrag eines anderen Ordners
    rmSync(join(watch, 'a.nzb.wird-hinzugefuegt'));
    const t = new Date(Date.now() - 5_000);
    utimesSync(join(watch, 'b.nzb.wird-hinzugefuegt'), t, t);
    const foreign = { path: join(home, 'anderswo', 'x.nzb.wird-hinzugefuegt'), size: 1, mtime: 2 };
    writeFileSync(join(process.env.NEOBINZ_HOME!, 'watch-imported.json'), JSON.stringify([...list, foreign]));
    // Neustart, Archivieren scheitert weiter: nur der Eintrag der fehlenden Markierung verschwindet, eine Warnung je Datei
    const blocked = make();
    await blocked.loadState();
    await blockArchive(/\.hinzugefuegt/, async () => { for (let i = 0; i < 3; i++) await blocked.scanWatchDir(); });
    assert.equal(blocked.jobs.length, 4);
    assert.deepEqual(readIndex(), [...list.filter((x: any) => x !== entry('a.nzb')), foreign], 'Reihenfolge bleibt');
    assert.deepEqual(archiveWarnings(blocked).map((l) => l.msg.split(':')[1].trim()).sort(), ['c.nzb', 'test.nzb']);
    assert.equal(notInfo(blocked).length, 3, 'dazu eine Warnung zur veränderten Markierung');
    // Neustart mit schreibbarem Ordner: unveränderte Markierungen werden archiviert, ihre Einträge entfernt
    const again = make();
    await again.loadState();
    await again.scanWatchDir();
    assert.equal(again.jobs.length, 4, 'nichts erneut übernommen');
    assert.deepEqual(readdirSync(watch).sort(), ['b.nzb.wird-hinzugefuegt', 'c.nzb.hinzugefuegt', 'test.nzb.hinzugefuegt']);
    assert.deepEqual(readIndex(), [entry('b.nzb'), foreign], 'veränderte Markierung behält ihren Eintrag');
    await again.scanWatchDir();
    assert.deepEqual(notInfo(again).map((l) => l.msg), ['Überwachter Ordner: b.nzb: frühere Übernahme liegt verändert als b.nzb.wird-hinzugefuegt – wird nicht erneut übernommen'], 'genau eine Warnung');
    // weiterer Neustart: die veränderte Markierung wird weder archiviert noch erneut übernommen
    const third = make();
    await third.loadState();
    await third.scanWatchDir();
    assert.equal(third.jobs.length, 4);
    assert.ok(existsSync(join(watch, 'b.nzb.wird-hinzugefuegt')));
    assert.deepEqual(readIndex(), [entry('b.nzb'), foreign]);
    // letzte Markierung gelöscht: die Liste wird als [] bzw. ohne diesen Eintrag geschrieben
    rmSync(join(watch, 'b.nzb.wird-hinzugefuegt'));
    writeFileSync(join(process.env.NEOBINZ_HOME!, 'watch-imported.json'), JSON.stringify([entry('b.nzb')]));
    const fourth = make();
    await fourth.loadState();
    await fourth.scanWatchDir();
    assert.equal(fourth.jobs.length, 4);
    assert.deepEqual(readIndex(), []);
  });

  test('0.7.3 D3: Absturz zwischen Ablegen und Löschen der Markierung → beim Start nur die Markierung entfernt, kein .1', async () => {
    const { engine, watch, make } = setup();
    await blockArchive(/\.hinzugefuegt/, () => engine.scanWatchDir());
    await engine.saveNow();
    assert.equal(readIndex().length, 1);
    copyFileSync(join(watch, 'test.nzb.wird-hinzugefuegt'), join(watch, 'test.nzb.hinzugefuegt'));
    const again = make();
    await again.loadState();
    await again.scanWatchDir();
    assert.equal(again.jobs.length, 1);
    assert.deepEqual(readdirSync(watch), ['test.nzb.hinzugefuegt']);
    assert.deepEqual(readIndex(), []);
  });

  test('0.7.3 D3: Markierung beim Start nicht abfragbar (Ordner 0444) → Eintrag bleibt, kein Import', { skip: noChmod && 'chmod wirkt hier nicht (root bzw. Windows)' }, async () => {
    const { engine, watch, make } = setup();
    await blockArchive(/\.hinzugefuegt/, () => engine.scanWatchDir());
    await engine.saveNow();
    const list = readIndex();
    assert.equal(list.length, 1);
    const again = make();
    await again.loadState();
    chmodSync(watch, 0o444);
    readOnly.push(watch);
    try {
      await again.scanWatchDir();
      assert.deepEqual(readIndex(), list);
      assert.equal(again.jobs.length, 1);
      assert.deepEqual(notInfo(again), []);
    } finally { chmodSync(watch, 0o755); }
    const third = make();
    await third.loadState();
    await third.scanWatchDir();
    assert.equal(third.jobs.length, 1);
    assert.deepEqual(readdirSync(watch), ['test.nzb.hinzugefuegt']);
    assert.deepEqual(readIndex(), []);
  });

  /** Laufwerk ausgehängt: der Einhängepunkt ist da, aber leer. Ergebnis: wieder einhängen. */
  const unmount = (watch: string) => {
    renameSync(watch, watch + '.weg');
    mkdirSync(watch);
    return () => { rmSync(watch, { recursive: true }); renameSync(watch + '.weg', watch); };
  };

  test('0.7.3 E1: überwachter Ordner beim Start leer → Nachweise bleiben, kein Doppelimport', async () => {
    const { engine, watch, make } = setup();
    await blockArchive(/\.hinzugefuegt/, () => engine.scanWatchDir());
    await engine.saveNow();
    const list = readIndex();
    assert.equal(list.length, 1);
    const mount = unmount(watch);
    const empty = make();
    await empty.loadState();
    await empty.scanWatchDir();
    assert.deepEqual(readIndex(), list, 'leerer Ordner: Nachweis bleibt');
    assert.deepEqual(notInfo(empty), []);
    mount();
    const again = make();
    await again.loadState();
    await again.scanWatchDir();
    assert.equal(again.jobs.length, 1, 'kein Doppelimport');
    assert.deepEqual(readdirSync(watch), ['test.nzb.hinzugefuegt']);
    assert.deepEqual(readIndex(), []);
  });

  for (const live of [false, true]) {
    test(`0.7.3 E1: überwachter Ordner ${live ? 'im Betrieb' : 'beim Start'} leer → offene Quittungen bleiben, kein Doppelimport`, async () => {
      const { engine, watch, make } = setup();
      const unblock = blockIndex();
      try { await blockArchive(/\.hinzugefuegt/, () => engine.scanWatchDir()); } finally { unblock(); }
      assert.equal(engine.watchPending.length, 1);
      const mount = unmount(watch);
      let e = engine;
      if (!live) { e = make(); await e.loadState(); }
      e.watchRetryAt = 0;
      await e.scanWatchDir();
      assert.equal(e.watchPending.length, 1, 'Quittung bleibt');
      await e.saveNow();
      assert.equal(readQueue().watchPending.length, 1);
      mount();
      const again = make();
      await again.loadState();
      await again.scanWatchDir();
      assert.equal(again.jobs.length, 1, 'kein Doppelimport');
      assert.equal(again.watchPending.length, 0);
      assert.deepEqual(readdirSync(watch), ['test.nzb.hinzugefuegt']);
    });
  }

  test('0.7.3 E1: Ordner nach dem Abfragen der Markierung nicht mehr leer bzw. Markierung einzeln gelöscht → Quittung entfernt', async () => {
    const { engine, watch } = setup();
    drop(watch, 'b.nzb', otherNzb(1));
    const unblock = blockIndex();
    try {
      await blockArchive(/\.hinzugefuegt/, async () => {
        await engine.scanWatchDir();
        rmSync(join(watch, 'test.nzb.wird-hinzugefuegt'));
        engine.watchRetryAt = 0;
        await engine.scanWatchDir();
      });
    } finally { unblock(); }
    assert.deepEqual(engine.watchPending.map((x) => basename(x.path)), ['b.nzb.wird-hinzugefuegt']);
  });

  /** Absturz direkt nach dem Umbenennen von `x.nzb`: Markierung liegt da, weder Auftrag noch Quittung gespeichert. */
  async function crashAfterClaim(engine: EngineT): Promise<void> {
    const real = engine.importWatched.bind(engine);
    engine.importWatched = async (claimed, base, name, done, startup) => {
      if (startup) return real(claimed, base, name, done, startup);
      throw new Error('simulierter Absturz');
    };
    await assert.rejects(engine.scanWatchDir(), /simulierter Absturz/);
  }

  for (const same of [true, false]) {
    test(`0.7.3 E2: veralteter Nachweis (${same ? 'gleiche' : 'andere'} Größe) und neue x.nzb, Absturz nach dem Umbenennen → die neue Datei wird übernommen`, async () => {
      const { engine, watch, make } = setup();
      const index = join(process.env.NEOBINZ_HOME!, 'watch-imported.json');
      await engine.saveNow();
      await engine.scanWatchDir(); // erster Durchgang (Start) ist vorbei
      const jobs = engine.jobs.length;
      await engine.saveNow();
      drop(watch, 'x.nzb', otherNzb(1));
      const st = statSync(join(watch, 'x.nzb'), { bigint: true });
      const other = { path: join(watch, 'y.nzb.wird-hinzugefuegt'), size: 1, mtime: 2 };
      writeFileSync(index, JSON.stringify([{ path: join(watch, 'x.nzb.wird-hinzugefuegt'), size: Number(st.size) + (same ? 0 : 1), mtime: Number(st.mtimeNs / 1_000_000n) }, other]));
      await crashAfterClaim(engine);
      assert.ok(existsSync(join(watch, 'x.nzb.wird-hinzugefuegt')));
      assert.deepEqual(readIndex(), [other], 'nur der veraltete Nachweis ist vor dem Umbenennen entfernt');
      const again = make();
      await again.loadState();
      await again.scanWatchDir();
      assert.equal(again.jobs.length, jobs + 1, 'neue Datei übernommen');
      assert.deepEqual(notInfo(again), []);
    });
  }

  test('0.7.3 E2: veraltete Quittung – neue Datei (auch gleiche) wird übernommen; nur verlorenes Umbenennen nach Neustart nicht', async () => {
    const { engine, watch, make } = setup();
    const marker = join(watch, 'test.nzb.wird-hinzugefuegt');
    const orig = join(watch, 'test.nzb');
    writeFileSync(join(watch, 'andere.txt'), 'x');
    const unblock = blockIndex();
    try {
      await blockArchive(/\.hinzugefuegt/, async () => {
        await engine.scanWatchDir();
        assert.equal(engine.watchPending.length, 1);
        await engine.saveNow();
        // Neustart nach Stromausfall: das Umbenennen ging verloren, Auftrag und Quittung sind gespeichert
        renameSync(marker, orig);
        const lost = make();
        await lost.loadState();
        await lost.scanWatchDir();
        assert.equal(lost.jobs.length, 1, 'kein Doppelimport');
        assert.equal(lost.watchPending.length, 1);
        // im selben Lauf: Markierung gelöscht und dieselbe Datei neu abgelegt → bewusst erneut
        renameSync(marker, orig);
        await engine.scanWatchDir();
        assert.equal(engine.jobs.length, 2, 'dieselbe Datei neu abgelegt');
        assert.equal(engine.watchPending.length, 1, 'alte Quittung entfernt');
        await engine.saveNow();
        // nach Neustart: andere Datei gleichen Namens → neue Übernahme, alte Quittung weg und schon gespeichert
        const third = make();
        await third.loadState();
        await third.scanWatchDir();
        rmSync(marker);
        drop(watch, 'test.nzb', otherNzb(2));
        await crashAfterClaim(third);
        assert.equal(readQueue().watchPending.length, 0, 'vor dem Umbenennen gespeichert');
        const fourth = make();
        await fourth.loadState();
        await fourth.scanWatchDir();
        assert.equal(fourth.jobs.length, 3, 'neue Datei nach Absturz übernommen');
      });
    } finally { unblock(); }
  });

  test('schreibgeschützter Ordner → nichts importiert, genau eine Warnung; Neustart importiert auch nichts', { skip: noChmod && 'chmod wirkt hier nicht (root bzw. Windows)' }, async () => {
    const { engine, watch, make } = setup();
    chmodSync(watch, 0o555);
    readOnly.push(watch);
    try {
      for (let i = 0; i < 3; i++) await engine.scanWatchDir();
      assert.equal(engine.jobs.length, 0, 'nichts importiert');
      const w = logLines(engine, /^Überwachter Ordner: test\.nzb: kann nicht umbenannt werden \(.+\) – NZB wird nicht übernommen$/);
      assert.equal(w.length, 1, JSON.stringify(engine.logs));
      assert.equal(w[0].level, 'warn');
      const again = make();
      await again.scanWatchDir();
      assert.equal(again.jobs.length, 0);
    } finally {
      chmodSync(watch, 0o755);
    }
    assert.deepEqual(readdirSync(watch), ['test.nzb']);
  });

  test('Normalfall und Neustart: einmal importiert, danach nie wieder', async () => {
    const { engine, watch, make } = setup();
    await engine.scanWatchDir();
    await engine.scanWatchDir();
    assert.equal(engine.jobs.length, 1);
    assert.deepEqual(readdirSync(watch), ['test.nzb.hinzugefuegt']);
    const again = make();
    await again.scanWatchDir();
    assert.equal(again.jobs.length, 0, 'Neustart importiert nichts erneut');
  });

  test('Rest eines Absturzes (.wird-hinzugefuegt) wird beim Start einmal importiert', async () => {
    const { watch, make } = setup();
    // Absturz nach dem ersten Umbenennen: nur noch die markierte Datei liegt da
    const p = join(watch, 'test.nzb');
    renameSync(p, `${p}.wird-hinzugefuegt`);
    const fresh = make();
    await fresh.scanWatchDir();
    await fresh.scanWatchDir();
    assert.equal(fresh.jobs.length, 1);
    assert.deepEqual(readdirSync(watch), ['test.nzb.hinzugefuegt']);
  });

  test('kaputte NZB → .fehler und Fehlerzeile', async () => {
    const { engine, watch } = setup();
    writeFileSync(join(watch, 'test.nzb'), '<nzb></nzb>');
    const old = new Date(Date.now() - 10_000);
    utimesSync(join(watch, 'test.nzb'), old, old);
    await engine.scanWatchDir();
    assert.equal(engine.jobs.length, 0);
    assert.deepEqual(readdirSync(watch), ['test.nzb.fehler']);
    assert.equal(logLines(engine, /^Überwachter Ordner: test\.nzb: /).filter((l) => l.level === 'error').length, 1);
  });

  // ---------------------------------------------------------------- 0.6.3 (Prüfbericht 0.6.2)
  const old = () => new Date(Date.now() - 10_000);
  /** NZB in den überwachten Ordner legen (mtime alt genug für die 2-s-Sperre). */
  const drop = (watch: string, name: string, content = nzb, t: Date = old()) => {
    const p = join(watch, name);
    writeFileSync(p, content);
    utimesSync(p, t, t);
    return p;
  };
  const otherNzb = (n: number) => makeTestRelease([{ name: `f${n}.bin`, data: randomBytes(500 + n) }]).nzbXml;
  const notInfo = (e: EngineT) => e.logs.filter((l) => l.level !== 'info');
  /** Speichern gelingt, meldet aber „fehlgeschlagen“: Quittung und Job liegen in queue.json, nichts wird archiviert (Absturz danach). */
  const crashAfterSave = (e: EngineT) => { const real = e.saveNow.bind(e); e.saveNow = async () => { await real(); return false; }; return real; };
  const readQueue = () => JSON.parse(readFileSync(join(process.env.NEOBINZ_HOME!, 'queue.json'), 'utf8'));

  test('B1/H1: 13× dieselbe latest.nzb → 13 Aufträge und 13 Archive, ohne Meldung', async () => {
    const { engine, watch } = setup();
    rmSync(join(watch, 'test.nzb'));
    for (let i = 1; i <= 13; i++) {
      drop(watch, 'latest.nzb', otherNzb(i), new Date(Date.now() - 10_000 - i * 1000));
      await engine.scanWatchDir();
    }
    assert.equal(engine.jobs.length, 13);
    const expected = ['latest.nzb.hinzugefuegt', ...Array.from({ length: 12 }, (_, i) => `latest.nzb.hinzugefuegt.${i + 1}`)].sort();
    assert.deepEqual(readdirSync(watch).sort(), expected);
    assert.deepEqual(notInfo(engine), []);
  });

  test('B1: belegte Archivnamen .hinzugefuegt … .10 → kleinste freie Nummer .11', async () => {
    const { engine, watch } = setup();
    for (let i = 0; i <= 10; i++) writeFileSync(join(watch, `test.nzb.hinzugefuegt${i ? '.' + i : ''}`), `alt ${i}`);
    await engine.scanWatchDir();
    assert.equal(engine.jobs.length, 1);
    assert.ok(existsSync(join(watch, 'test.nzb.hinzugefuegt.11')));
    assert.equal(readFileSync(join(watch, 'test.nzb.hinzugefuegt.10'), 'utf8'), 'alt 10', 'nichts überschrieben');
    assert.deepEqual(notInfo(engine), []);
  });

  test('B1a: neue x.nzb neben der Markierung der laufenden Übernahme → ohne Meldung erst später übernommen', async () => {
    const { engine, watch } = setup();
    const real = engine.saveNow.bind(engine);
    engine.saveNow = async () => false; // Übernahme bleibt offen (Quittung in watchPending)
    await engine.scanWatchDir();
    drop(watch, 'test.nzb', otherNzb(1));
    await engine.scanWatchDir();
    assert.equal(engine.jobs.length, 1, 'neue Datei in diesem Durchgang übersprungen');
    assert.ok(existsSync(join(watch, 'test.nzb')));
    engine.saveNow = real;
    await engine.scanWatchDir(); // archiviert die erste Markierung
    await engine.scanWatchDir(); // übernimmt die neue Datei
    assert.equal(engine.jobs.length, 2);
    assert.deepEqual(readdirSync(watch).sort(), ['test.nzb.hinzugefuegt', 'test.nzb.hinzugefuegt.1']);
    assert.deepEqual(notInfo(engine), []);
  });

  test('B1c/B8: .fehler-Ablage scheitert → eine Warnung; neue gleichnamige NZB → eine Warnung und übersprungen', async () => {
    const { engine, watch } = setup();
    drop(watch, 'test.nzb', '<nzb></nzb>');
    await blockArchive(/\.fehler/, async () => {
      await engine.scanWatchDir();
      await engine.scanWatchDir();
      assert.equal(logLines(engine, /^Überwachter Ordner: test\.nzb: konnte nicht als \.fehler abgelegt werden \(simulierter E\/A-Fehler\)$/).filter((l) => l.level === 'warn').length, 1);
      assert.ok(existsSync(join(watch, 'test.nzb.wird-hinzugefuegt')));
      drop(watch, 'test.nzb');
      for (let i = 0; i < 3; i++) await engine.scanWatchDir();
    });
    assert.equal(engine.jobs.length, 0);
    assert.ok(existsSync(join(watch, 'test.nzb')), 'neue Datei bleibt liegen');
    const w = logLines(engine, /^Überwachter Ordner: test\.nzb: frühere Übernahme liegt noch als test\.nzb\.wird-hinzugefuegt – neue Datei wird übersprungen$/);
    assert.equal(w.length, 1, JSON.stringify(engine.logs));
    assert.equal(w[0].level, 'warn');
  });

  test('B1.3/N2: lange Mehrbyte-Namen → Archiv endet auf .nzb.hinzugefuegt, ≤ 255 Byte; gleicher Anfang → zwei Archive; .neobinz-import entfernt', async () => {
    const { engine, watch } = setup();
    rmSync(join(watch, 'test.nzb'));
    const n250 = 'ä'.repeat(123) + '.nzb';
    const a = 'ä'.repeat(120) + 'xyz1.nzb', b = 'ä'.repeat(120) + 'xyz2.nzb';
    assert.equal(Buffer.byteLength(n250), 250);
    for (const n of [n250, a, b]) drop(watch, n);
    await engine.scanWatchDir();
    assert.equal(engine.jobs.length, 3);
    const names = readdirSync(watch);
    assert.equal(names.length, 3, JSON.stringify(names));
    for (const n of names) {
      assert.ok(Buffer.byteLength(n) <= 255, `${Buffer.byteLength(n)} Byte`);
      assert.match(n, /\.nzb\.hinzugefuegt(\.\d+)?$/);
    }
    assert.ok(names.some((n) => n.endsWith('.nzb.hinzugefuegt')));
    assert.equal(new Set(names).size, 3);
    assert.equal(existsSync(join(watch, '.neobinz-import')), false, 'leerer Importordner wird entfernt');
    assert.deepEqual(notInfo(engine), []);
  });

  test('B2: Quittung trägt jobId; fehlt die NZB-Kopie nach Neustart, wird die Markierung erneut übernommen', async () => {
    const { engine, watch, make } = setup();
    crashAfterSave(engine);
    await engine.scanWatchDir();
    const q = readQueue();
    assert.equal(q.watchPending.length, 1);
    assert.deepEqual(Object.keys(q.watchPending[0]), ['path', 'size', 'mtime', 'jobId']);
    assert.equal(q.watchPending[0].jobId, engine.jobs[0].id);
    assert.equal(q.watchPending[0].path, join(watch, 'test.nzb.wird-hinzugefuegt'));
    rmSync(join(process.env.NEOBINZ_HOME!, 'nzb', `${engine.jobs[0].id}.nzb`)); // z. B. Stromausfall
    const again = make();
    await again.loadState();
    assert.equal(again.jobs.length, 0);
    await again.scanWatchDir();
    assert.equal(again.jobs.length, 1, 'erneut übernommen');
    assert.equal(logLines(again, /^Überwachter Ordner: test\.nzb: Auftrag fehlte nach Neustart – wird erneut übernommen$/).filter((l) => l.level === 'info').length, 1);
    assert.deepEqual(readdirSync(watch), ['test.nzb.hinzugefuegt']);
  });

  test('B2: Quittung ohne jobId (0.6.2) gilt weiter wie bisher', async () => {
    const { engine, watch, make } = setup();
    crashAfterSave(engine);
    await engine.scanWatchDir();
    const q = readQueue();
    delete q.watchPending[0].jobId;
    q.jobs = [];
    writeFileSync(join(process.env.NEOBINZ_HOME!, 'queue.json'), JSON.stringify(q));
    rmSync(join(process.env.NEOBINZ_HOME!, 'queue.json.bak'), { force: true });
    const again = make();
    await again.loadState();
    await again.scanWatchDir();
    assert.equal(again.jobs.length, 0, 'kein erneuter Import');
    assert.deepEqual(readdirSync(watch), ['test.nzb.hinzugefuegt']);
  });

  test('B3/B1b: Markierung ändert sich vor dem Archivieren → Warnung, watch-imported.json, kein zweiter Auftrag; neue Datei archiviert sie', async () => {
    const { engine, watch, make } = setup();
    const real = engine.saveNow.bind(engine);
    engine.saveNow = async () => false;
    await engine.scanWatchDir();
    const marker = join(watch, 'test.nzb.wird-hinzugefuegt');
    const t = new Date(Date.now() - 5_000);
    utimesSync(marker, t, t); // z. B. Sync-Programm
    engine.saveNow = real;
    await engine.scanWatchDir();
    const w = logLines(engine, /^Überwachter Ordner: test\.nzb: wurde während der Übernahme verändert – bleibt als test\.nzb\.wird-hinzugefuegt liegen$/);
    assert.equal(w.length, 1, JSON.stringify(engine.logs));
    assert.equal(w[0].level, 'warn');
    assert.ok(existsSync(marker), 'nicht archiviert');
    const st = statSync(marker, { bigint: true });
    const list = JSON.parse(readFileSync(join(process.env.NEOBINZ_HOME!, 'watch-imported.json'), 'utf8'));
    assert.deepEqual(list, [{ path: marker, size: Number(st.size), mtime: Number(st.mtimeNs / 1_000_000n) }]);
    assert.equal(engine.watchPending.length, 0);
    await engine.saveNow();
    const again = make();
    await again.loadState();
    await again.scanWatchDir();
    await again.scanWatchDir();
    assert.equal(again.jobs.length, 1, 'nur der gespeicherte Auftrag, kein zweiter Import');
    // B1b: neue test.nzb → die schon übernommene Markierung wird archiviert, die neue Datei übernommen
    drop(watch, 'test.nzb', otherNzb(2));
    await again.scanWatchDir();
    assert.equal(again.jobs.length, 2);
    assert.deepEqual(readdirSync(watch).sort(), ['test.nzb.hinzugefuegt', 'test.nzb.hinzugefuegt.1']);
    const list2 = JSON.parse(readFileSync(join(process.env.NEOBINZ_HOME!, 'watch-imported.json'), 'utf8'));
    assert.deepEqual(list2, [], 'Eintrag entfernt');
    assert.deepEqual(notInfo(again), []);
  });

  test('B4/M3/C6: .neobinz-import ist eine Datei → genau eine Warnung je NZB (Importordner nicht verfügbar)', async () => {
    const { engine, watch } = setup();
    rmSync(join(watch, 'test.nzb'));
    writeFileSync(join(watch, '.neobinz-import'), 'x');
    const n1 = 'ä'.repeat(120) + '.nzb', n2 = 'ö'.repeat(120) + '.nzb';
    drop(watch, n1); drop(watch, n2);
    for (let i = 0; i < 5; i++) await engine.scanWatchDir(); // 5 Durchgänge ≈ 25 s
    assert.equal(engine.jobs.length, 0);
    const w = notInfo(engine);
    assert.equal(w.length, 2, JSON.stringify(engine.logs));
    for (const n of [n1, n2]) {
      // C6: Fehlertext wie in Rust
      assert.equal(w.filter((l) => l.level === 'warn' && l.msg === `Überwachter Ordner: ${n}: kann nicht umbenannt werden (Importordner nicht verfügbar) – NZB wird nicht übernommen`).length, 1);
    }
    assert.equal(readFileSync(join(watch, '.neobinz-import'), 'utf8'), 'x', 'Datei unangetastet');
  });

  test('B5/N1: identisches Archiv existiert schon (Absturz zwischen Ablegen und Löschen) → Markierung weg, kein .1', async () => {
    for (const how of ['hardlink', 'kopie']) {
      const { engine, watch, make } = setup();
      crashAfterSave(engine);
      await engine.scanWatchDir();
      const marker = join(watch, 'test.nzb.wird-hinzugefuegt');
      if (how === 'hardlink') linkSync(marker, join(watch, 'test.nzb.hinzugefuegt'));
      else copyFileSync(marker, join(watch, 'test.nzb.hinzugefuegt'));
      const again = make();
      await again.loadState();
      await again.scanWatchDir();
      assert.equal(again.jobs.length, 1, how);
      assert.deepEqual(readdirSync(watch), ['test.nzb.hinzugefuegt'], how);
      assert.deepEqual(notInfo(again), [], how);
    }
    // nur für Markierungen aus einem früheren Lauf: eine neue Übernahme mit gleichem Inhalt bekommt ihr eigenes Archiv
    const { engine, watch } = setup();
    copyFileSync(join(watch, 'test.nzb'), join(watch, 'test.nzb.hinzugefuegt'));
    await engine.scanWatchDir();
    assert.equal(engine.jobs.length, 1);
    assert.deepEqual(readdirSync(watch).sort(), ['test.nzb.hinzugefuegt', 'test.nzb.hinzugefuegt.1']);
  });

  test('B6/N3: Speicher-Backoff aktiv → Durchgang speichert nicht selbst; Platzprüfung sofort; archiviert erst nach dem Speichern', async () => {
    const { engine, watch } = setup();
    engine.saveFailures = 1;
    engine.saveRetryAt = Date.now() + 60_000;
    let saves = 0;
    const real = engine.saveNow.bind(engine);
    engine.saveNow = async () => { saves++; return real(); };
    await engine.scanWatchDir();
    await engine.scanWatchDir();
    assert.equal(saves, 0, 'kein Speichern während des Backoffs');
    assert.equal(engine.jobs.length, 1);
    assert.equal(engine.jobs[0].spaceChecked, true, 'Platzprüfung trotzdem');
    assert.equal(engine.watchPending.length, 1, 'Quittung bleibt');
    assert.ok(existsSync(join(watch, 'test.nzb.wird-hinzugefuegt')));
    engine.saveRetryAt = Date.now() - 1; // Backoff abgelaufen
    await engine.scanWatchDir();
    assert.equal(saves, 1);
    assert.deepEqual(readdirSync(watch), ['test.nzb.hinzugefuegt']);
    assert.equal(engine.watchPending.length, 0);
  });

  test('B10: Speicherfehler während der Übernahme → archiviert erst nach erfolgreichem Speichern', { skip: noChmod && 'chmod wirkt hier nicht (root bzw. Windows)' }, async () => {
    const { engine, watch } = setup();
    const data = process.env.NEOBINZ_HOME!;
    chmodSync(data, 0o555);
    readOnly.push(data);
    try {
      await engine.scanWatchDir();
      assert.equal(logLines(engine, /^Speichern fehlgeschlagen: /).length, 1);
      await engine.scanWatchDir();
      assert.equal(engine.jobs.length, 1);
      assert.ok(existsSync(join(watch, 'test.nzb.wird-hinzugefuegt')), 'nicht archiviert');
    } finally {
      chmodSync(data, 0o755);
    }
    await sleep(Math.max(0, engine.saveRetryAt - Date.now()) + 20);
    await engine.scanWatchDir();
    assert.deepEqual(readdirSync(watch), ['test.nzb.hinzugefuegt']);
    assert.equal(readQueue().watchPending.length, 1, 'Quittung im selben Snapshot wie der Auftrag gespeichert');
    assert.equal(engine.jobs.length, 1);
  });

  test('B10: mehrere NZBs in einem Durchgang → genau eine Platzprüfung, alle Aufträge spaceChecked', async () => {
    const { engine, watch } = setup();
    for (let i = 1; i <= 3; i++) drop(watch, `n${i}.nzb`, otherNzb(i));
    let checks = 0;
    const real = engine.evaluateSpace.bind(engine);
    engine.evaluateSpace = async (...a: any[]) => { checks++; return real(...a); };
    process.env.NEOBINZ_TEST_FAST = '1';
    try {
      await engine.scanWatchDir();
      await engine.scanWatchDir(); // ohne neue Dateien: keine Platzprüfung
    } finally {
      delete process.env.NEOBINZ_TEST_FAST;
    }
    assert.equal(engine.jobs.length, 4);
    assert.equal(checks, 1);
    assert.ok(engine.jobs.every((j) => j.spaceChecked));
    assert.equal(logLines(engine, /^Testmodus: gebündelte Platzprüfung für 4 Aufträge aus dem überwachten Ordner$/).length, 1);
    assert.equal(logLines(engine, /^Testmodus: /).length, 1);
  });

  test('B7/N4: mtime in ganzen ms, aus ns abgerundet (Quittung)', async () => {
    const { mtimeMsFromNs } = await import('../src/engine.ts');
    const ns = 1700000000123999999n;
    assert.equal(mtimeMsFromNs(ns), 1700000000123);
    assert.equal(Math.floor(Number(ns) / 1e6), 1700000000124, 'Double-Rundung wäre falsch');
    const { engine, watch } = setup();
    const p = join(watch, 'test.nzb');
    const r = spawnSync('touch', ['-d', '@1700000000.123999999', p]);
    if (r.status !== 0 || statSync(p, { bigint: true }).mtimeNs !== ns) return; // Dateisystem ohne ns-Auflösung
    engine.saveNow = async () => false;
    await engine.scanWatchDir();
    assert.equal(engine.watchPending.length, 1);
    assert.equal(engine.watchPending[0].mtime, 1700000000123);
  });

  // ---------------------------------------------------------------- 0.6.3 Nachtrag C
  const readImported = () => JSON.parse(readFileSync(join(process.env.NEOBINZ_HOME!, 'watch-imported.json'), 'utf8'));

  test('C1: Quittung mit bekanntem Auftrag, Markierung vor dem Neustart verändert → kein zweiter Auftrag, Warnung, watch-imported.json', async () => {
    const { engine, watch, make } = setup();
    crashAfterSave(engine);
    await engine.scanWatchDir();
    const marker = join(watch, 'test.nzb.wird-hinzugefuegt');
    const t = new Date(Date.now() - 3_000);
    utimesSync(marker, t, t);
    const again = make();
    await again.loadState();
    await again.scanWatchDir();
    await again.scanWatchDir();
    assert.equal(again.jobs.length, 1, 'genau ein Auftrag');
    const w = logLines(again, /^Überwachter Ordner: test\.nzb: wurde während der Übernahme verändert – bleibt als test\.nzb\.wird-hinzugefuegt liegen$/);
    assert.equal(w.length, 1, JSON.stringify(again.logs));
    assert.equal(w[0].level, 'warn');
    assert.ok(existsSync(marker), 'nicht archiviert');
    const st = statSync(marker, { bigint: true });
    assert.deepEqual(readImported(), [{ path: marker, size: Number(st.size), mtime: Number(st.mtimeNs / 1_000_000n) }]);
    // weiterer Neustart: auch dann kein Import
    await again.saveNow();
    const third = make();
    await third.loadState();
    await third.scanWatchDir();
    assert.equal(third.jobs.length, 1);
  });

  test('C1: Quittung mit bekanntem Auftrag, Markierung fehlt, neue gleichnamige NZB → wird übernommen (2 Aufträge, keine Warnung)', async () => {
    const { engine, watch, make } = setup();
    let crashed = false;
    const real = engine.saveNow.bind(engine);
    engine.saveNow = async () => (crashed ? false : real());
    await engine.scanWatchDir(); // gespeichert (Quittung), dann archiviert
    assert.deepEqual(readdirSync(watch), ['test.nzb.hinzugefuegt']);
    assert.equal(readQueue().watchPending.length, 1, 'Absturz, bevor queue.json ohne Quittung gespeichert wurde');
    crashed = true;
    drop(watch, 'test.nzb', otherNzb(7)); // vor dem Neustart: neue Datei gleichen Namens, anderer Inhalt
    const again = make();
    await again.loadState();
    assert.equal(again.jobs.length, 1);
    await again.scanWatchDir();
    await again.scanWatchDir();
    assert.equal(again.jobs.length, 2, 'neue Datei übernommen');
    assert.deepEqual(readdirSync(watch).sort(), ['test.nzb.hinzugefuegt', 'test.nzb.hinzugefuegt.1']);
    assert.equal(readFileSync(join(watch, 'test.nzb.hinzugefuegt'), 'utf8'), nzb, 'altes Archiv bleibt');
    assert.deepEqual(notInfo(again), []);
    assert.equal(existsSync(join(process.env.NEOBINZ_HOME!, 'watch-imported.json')), false);
    assert.equal(again.watchPending.length, 0);
  });

  test('C2: Auftrag der Quittung steht nur im Verlauf → beim Start kein neuer Auftrag, Markierung archiviert', async () => {
    const { engine, watch, make } = setup();
    let fail = true;
    const real = engine.saveNow.bind(engine);
    engine.saveNow = async () => (fail ? false : real());
    await engine.scanWatchDir(); // übernommen, Speichern scheitert, Quittung bleibt
    const job = engine.jobs[0];
    // Auftrag wird fertig: in den Verlauf, raus aus der Warteschlange
    engine.history.unshift({ id: job.id, name: job.name, status: 'done', sizeBytes: 0, completedAt: Date.now(), durationSec: 0, path: '', message: 'ok', log: [] } as any);
    engine.jobs = [];
    fail = false;
    await real(); // Quittung mit jobId, aber ohne Auftrag in queue.json
    assert.equal(readQueue().watchPending[0].jobId, job.id);
    const again = make();
    await again.loadState();
    await again.scanWatchDir();
    assert.equal(again.jobs.length, 0, 'nicht neu importiert');
    assert.deepEqual(readdirSync(watch), ['test.nzb.hinzugefuegt']);
    assert.equal(logLines(again, /Auftrag fehlte nach Neustart/).length, 0);
  });

  test('C2: Auftrag gelöscht, solange die Quittung besteht → jobDone: true; beim Start kein neuer Auftrag, Markierung archiviert', async () => {
    const { engine, watch, make } = setup();
    let fail = true;
    const real = engine.saveNow.bind(engine);
    engine.saveNow = async () => (fail ? false : real());
    await engine.scanWatchDir();
    const jid = engine.jobs[0].id;
    await engine.deleteJob(jid, false); // vom Nutzer gelöscht, nicht im Verlauf
    assert.equal(engine.history.length, 0);
    fail = false;
    await real();
    const r = readQueue().watchPending[0];
    assert.deepEqual(Object.keys(r), ['path', 'size', 'mtime', 'jobId', 'jobDone']);
    assert.equal(r.jobId, jid);
    assert.equal(r.jobDone, true);
    const again = make();
    await again.loadState();
    await again.scanWatchDir();
    assert.equal(again.jobs.length, 0, 'nicht neu importiert');
    assert.deepEqual(readdirSync(watch), ['test.nzb.hinzugefuegt']);
    assert.equal(logLines(again, /Auftrag fehlte nach Neustart/).length, 0);
  });

  test('C4: beim Start werden *.neobinz-tmp-Dateien im überwachten Ordner gelöscht (keine Ordner, keine Symlinks)', { skip: process.platform === 'win32' && 'Symlinks brauchen unter Windows Adminrechte' }, async () => {
    const { engine, watch } = setup();
    writeFileSync(join(watch, 'test.nzb.hinzugefuegt.neobinz-tmp'), 'halb');
    writeFileSync(join(watch, '.0123456789ab.neobinz-tmp'), 'halb');
    mkdirSync(join(watch, 'ordner.neobinz-tmp'));
    writeFileSync(join(watch, 'ordner.neobinz-tmp', 'innen.neobinz-tmp'), 'bleibt');
    const target = join(watch, '..', 'ziel.txt');
    writeFileSync(target, 'ziel');
    symlinkSync(target, join(watch, 'link.neobinz-tmp'));
    await engine.scanWatchDir();
    assert.equal(engine.jobs.length, 1);
    assert.deepEqual(readdirSync(watch).sort(), ['link.neobinz-tmp', 'ordner.neobinz-tmp', 'test.nzb.hinzugefuegt']);
    assert.ok(existsSync(join(watch, 'ordner.neobinz-tmp', 'innen.neobinz-tmp')), 'nicht rekursiv');
    assert.equal(readFileSync(target, 'utf8'), 'ziel');
  });

  test('B9/N6: ohne Hardlinks → Kopie über .neobinz-tmp, vorhandenes Archiv bleibt; Fehler → keine Reste', async () => {
    const { link, rename } = fsp;
    const eperm = () => Object.assign(new Error('EPERM'), { code: 'EPERM' });
    (fsp as any).link = async () => { throw eperm(); };
    try {
      const { engine, watch } = setup();
      writeFileSync(join(watch, 'test.nzb.hinzugefuegt'), 'alt');
      await engine.scanWatchDir();
      assert.equal(engine.jobs.length, 1);
      assert.deepEqual(readdirSync(watch).sort(), ['test.nzb.hinzugefuegt', 'test.nzb.hinzugefuegt.1']);
      assert.equal(readFileSync(join(watch, 'test.nzb.hinzugefuegt'), 'utf8'), 'alt');
      assert.equal(readFileSync(join(watch, 'test.nzb.hinzugefuegt.1'), 'utf8'), nzb);
      assert.deepEqual(notInfo(engine), []);
      // Ablegen scheitert beim Umbenennen der tmp-Datei
      const s2 = setup();
      (fsp as any).rename = async (a: any, b: any) => {
        if (/\.hinzugefuegt(\.\d+)?$/.test(String(b))) throw Object.assign(new Error('simulierter E/A-Fehler'), { code: 'EIO' });
        return rename(a, b);
      };
      await s2.engine.scanWatchDir();
      assert.deepEqual(readdirSync(s2.watch), ['test.nzb.wird-hinzugefuegt'], 'keine .neobinz-tmp-Reste');
      assert.equal(logLines(s2.engine, /^Überwachter Ordner: test\.nzb: übernommen, aber nicht umbenannt \(simulierter E\/A-Fehler\) – bleibt als test\.nzb\.wird-hinzugefuegt liegen$/).length, 1);
      // langer Mehrbyte-Name: `<ziel>.neobinz-tmp` wäre über 255 Byte → versteckter Zufallsname, keine Reste
      (fsp as any).rename = rename;
      const s3 = setup();
      rmSync(join(s3.watch, 'test.nzb'));
      const longName = 'ä'.repeat(123) + '.nzb';
      drop(s3.watch, longName);
      let tmpSeen = '';
      (fsp as any).rename = async (a: any, b: any) => { if (String(a).endsWith('.neobinz-tmp')) tmpSeen = String(a); return rename(a, b); };
      await s3.engine.scanWatchDir();
      assert.equal(s3.engine.jobs.length, 1);
      assert.match(basename(tmpSeen), /^\.[0-9a-f]{12}\.neobinz-tmp$/);
      const left = readdirSync(s3.watch);
      assert.equal(left.length, 1, JSON.stringify(left));
      assert.ok(left[0].endsWith('.nzb.hinzugefuegt') && Buffer.byteLength(left[0]) <= 255, left[0]);
      assert.deepEqual(notInfo(s3.engine), []);
    } finally {
      (fsp as any).link = link;
      (fsp as any).rename = rename;
    }
  });
});

// ---------------------------------------------------------------- M1: Datei-Handles

/** Offene Dateideskriptoren dieses Prozesses, die unter `dir` liegen (nur Linux). */
function openFdsUnder(dir: string): string[] {
  if (!existsSync('/proc/self/fd')) return [];
  const out: string[] = [];
  for (const fd of readdirSync('/proc/self/fd')) {
    try { const t = readlinkSync(`/proc/self/fd/${fd}`); if (t.startsWith(resolve(dir))) out.push(t); } catch { /* geschlossen */ }
  }
  return out;
}

describe('M1/BUG-003: openFile/closeFile-Race', () => {
  test('Löschen während des Öffnens: kein Handle offen, Ordner nicht neu angelegt', async () => {
    const root = mkdtempSync(join(home, 'race-'));
    const eng: any = Object.create(Engine.prototype);
    const job: any = { dir: join(root, 'job.abcdef123456'), deleted: false };
    const f: any = { index: 0, handle: null, opening: null, writes: 0 };
    const p = eng.openFile(job, f); // Download-Task beginnt zu schreiben
    job.deleted = true; // gleichzeitig: Job gelöscht
    await eng.closeFile(f);
    await assert.rejects(p);
    assert.equal(f.handle, null);
    assert.equal(existsSync(job.dir), false, 'Ordner des gelöschten Jobs nicht wieder angelegt');
    assert.deepEqual(openFdsUnder(root), []);
  });

  test('Stopp während des Öffnens (Ordner existiert): Handle wird geschlossen, nichts geschrieben', async () => {
    const root = mkdtempSync(join(home, 'race-'));
    const eng: any = Object.create(Engine.prototype);
    const job: any = { dir: join(root, 'job.abcdef123456'), deleted: false };
    mkdirSync(job.dir);
    const f: any = { index: 0, handle: null, opening: null, writes: 0 };
    const p = eng.openFile(job, f);
    await eng.closeFile(f);
    await assert.rejects(p);
    assert.equal(f.handle, null);
    assert.deepEqual(openFdsUnder(root), []);
  });

  test('writePart zählt writes vor dem Öffnen', async () => {
    const root = mkdtempSync(join(home, 'race-'));
    const eng: any = Object.create(Engine.prototype);
    const job: any = { dir: join(root, 'job.abcdef123456'), deleted: false };
    const f: any = { index: 0, handle: null, opening: null, writes: 0, finished: false, finalName: null, yencName: null, fileSize: null };
    const w = eng.writePart({ job, f, s: 0 }, { name: 'x', fileSize: 3, begin: 1, part: 1, data: Buffer.from('abc') });
    assert.equal(f.writes, 1, 'deleteJob/stop sehen den laufenden Schreibvorgang sofort');
    await w;
    assert.equal(f.writes, 0);
    await eng.closeFile(f);
    assert.equal(readFileSync(join(job.dir, '0000.neobinz-part'), 'utf8'), 'abc');
    assert.deepEqual(openFdsUnder(root), []);
  });
});

// ---------------------------------------------------------------- K2 + H4: Aufräumen

describe('K2: lose Dateien neben Archiven', { skip: !has7z && '7z fehlt' }, () => {
  function release() {
    const src = mkdtempSync(join(home, 'z-'));
    writeFileSync(join(src, 'subs.srt'), '1\n00:00 Hallo\n');
    assert.equal(spawnSync(SEVENZIP, ['a', '-t7z', '-mx0', 'subs.7z', 'subs.srt'], { cwd: src }).status, 0, '7z erstellen');
    const movie = randomBytes(220_000);
    return { movie, rel: makeTestRelease([{ name: 'movie.mkv', data: movie }, { name: 'subs.7z', data: readFileSync(join(src, 'subs.7z')) }], { segmentSize: 100_000 }) };
  }
  for (const cleanupAll of [false, true]) {
    test(`movie.mkv + subs.7z ${cleanupAll ? 'mit' : 'ohne'} cleanupAll: beide Inhalte landen im Ziel`, async () => {
      const { movie, rel } = release();
      const srv = await startMockNntp({ articles: rel.articles, username: 'u', password: 'p', port: await port() });
      mocks.push(srv);
      const cfg = makeCfg(`mixed-${cleanupAll}`, srv.port);
      cfg.post.cleanupAll = cleanupAll;
      const engine = new Engine(cfg);
      await engine.start();
      try {
        await engine.addNzb(rel.nzbXml, 'Gemischt.nzb');
        await waitFor(() => engine.history.length === 1, 30_000, 'Job fertig');
        const h = engine.history[0];
        assert.equal(h.status, 'done', h.message + '\n' + h.log.join('\n'));
        assert.deepEqual(tree(h.path), ['movie.mkv', 'subs.srt']);
        assert.ok(readFileSync(join(h.path, 'movie.mkv')).equals(movie), 'keine Nutzdatei verloren');
        assert.deepEqual(readdirSync(cfg.downloadDir), [], 'Download-Ordner aufgeräumt');
      } finally {
        await engine.stop();
      }
    });
  }
});

describe('H4: cleanupAll löscht nur, was sicher dem Job gehört', { skip: !hasPar2 && 'par2 fehlt' }, () => {
  function withPar2(files: Array<{ name: string; data: Buffer }>) {
    const src = mkdtempSync(join(home, 'p-'));
    for (const f of files) writeFileSync(join(src, f.name), f.data);
    assert.equal(spawnSync(PAR2, ['c', '-q', '-q', '-r10', '-n1', '-s65536', 'set.par2', ...files.map((f) => f.name)], { cwd: src }).status, 0);
    return [...files, ...readdirSync(src).filter((x) => x.endsWith('.par2')).map((n) => ({ name: n, data: readFileSync(join(src, n)) }))];
  }

  test('Film.Sammlung/privat.txt und Film.2023.German.0123456789ab/anderer.mkv bleiben bei Job „Film“', async () => {
    const film = randomBytes(250_000);
    const rel = makeTestRelease(withPar2([{ name: 'film.mkv', data: film }]), { segmentSize: 100_000 });
    const srv = await startMockNntp({ articles: rel.articles, username: 'u', password: 'p', port: await port() });
    mocks.push(srv);
    const cfg = makeCfg('prefix', srv.port);
    cfg.post.cleanupAll = true;
    const inc = cfg.downloadDir;
    mkdirSync(join(inc, 'Film.Sammlung', 'sub'), { recursive: true });
    writeFileSync(join(inc, 'Film.Sammlung', 'privat.txt'), 'meins');
    writeFileSync(join(inc, 'Film.Sammlung', 'sub', 'tief.txt'), 'meins');
    mkdirSync(join(inc, 'Film.2023.German.0123456789ab'), { recursive: true });
    writeFileSync(join(inc, 'Film.2023.German.0123456789ab', 'anderer.mkv'), 'x'.repeat(1000));
    const engine = new Engine(cfg);
    await engine.start();
    try {
      await engine.addNzb(rel.nzbXml, 'Film.nzb');
      await waitFor(() => engine.history.length === 1, 30_000, 'Job fertig');
      const h = engine.history[0];
      assert.equal(h.status, 'done', h.message + '\n' + h.log.join('\n'));
      assert.ok(readFileSync(join(h.path, 'film.mkv')).equals(film));
      assert.equal(readFileSync(join(inc, 'Film.Sammlung', 'privat.txt'), 'utf8'), 'meins');
      assert.equal(readFileSync(join(inc, 'Film.Sammlung', 'sub', 'tief.txt'), 'utf8'), 'meins');
      assert.equal(readFileSync(join(inc, 'Film.2023.German.0123456789ab', 'anderer.mkv'), 'utf8'), 'x'.repeat(1000));
      assert.deepEqual(readdirSync(inc).sort(), ['Film.2023.German.0123456789ab', 'Film.Sammlung']);
    } finally {
      await engine.stop();
    }
  });

  test('aus einem fremden Ordner übernommen: nur die übernommene Datei wandert, privat.txt und der Ordner bleiben', async () => {
    const film = randomBytes(250_000);
    const files = withPar2([{ name: 'film.mkv', data: film }]);
    const rel = makeTestRelease(files, { segmentSize: 50_000 });
    const srv = await startMockNntp({ articles: rel.articles, username: 'u', password: 'p', port: await port() });
    mocks.push(srv);
    const cfg = makeCfg('adopt-foreign', srv.port);
    cfg.post.cleanupAll = true;
    const foreign = join(cfg.downloadDir, 'Film'); // z. B. alter Alt.Binz-Ordner
    mkdirSync(foreign, { recursive: true });
    writeFileSync(join(foreign, 'film.mkv'), film);
    writeFileSync(join(foreign, 'privat.txt'), 'meins');
    writeFileSync(join(foreign, 'set.par2'), files.find((f) => f.name === 'set.par2')!.data);
    const engine = new Engine(cfg);
    await engine.start();
    try {
      await engine.addNzb(rel.nzbXml, 'Film.nzb');
      await waitFor(() => engine.history.length === 1, 30_000, 'Job fertig');
      const h = engine.history[0];
      assert.equal(h.status, 'done', h.message + '\n' + h.log.join('\n'));
      assert.ok(h.log.some((l: string) => /film\.mkv: schon vorhanden/.test(l)), 'film.mkv wurde übernommen');
      assert.ok(readFileSync(join(h.path, 'film.mkv')).equals(film));
      assert.equal(readFileSync(join(foreign, 'privat.txt'), 'utf8'), 'meins', 'fremde Datei bleibt');
      assert.ok(existsSync(join(foreign, 'set.par2')), 'auch die par2 des fremden Ordners wird nicht gelöscht');
    } finally {
      await engine.stop();
    }
  });

  test('A5: ohne „alles aufräumen“ bleiben par2 und .neobinz-part im fremden Ordner liegen', async () => {
    const film = randomBytes(250_000);
    const files = withPar2([{ name: 'film.mkv', data: film }]);
    const rel = makeTestRelease(files, { segmentSize: 50_000 });
    const srv = await startMockNntp({ articles: rel.articles, username: 'u', password: 'p', port: await port() });
    mocks.push(srv);
    const cfg = makeCfg('adopt-foreign-par2', srv.port);
    cfg.post.cleanupAll = false;
    cfg.post.deletePar2 = true;
    const foreign = join(cfg.downloadDir, 'Film');
    mkdirSync(foreign, { recursive: true });
    writeFileSync(join(foreign, 'film.mkv'), film);
    writeFileSync(join(foreign, 'set.par2'), files.find((f) => f.name === 'set.par2')!.data);
    writeFileSync(join(foreign, '0000.neobinz-part'), 'rest');
    const engine = new Engine(cfg);
    await engine.start();
    try {
      await engine.addNzb(rel.nzbXml, 'Film.nzb');
      await waitFor(() => engine.history.length === 1, 30_000, 'Job fertig');
      const h = engine.history[0];
      assert.equal(h.status, 'done', h.message + '\n' + h.log.join('\n'));
      assert.ok(h.log.some((l: string) => /film\.mkv: schon vorhanden/.test(l)), 'film.mkv wurde übernommen');
      assert.deepEqual(readdirSync(foreign).sort(), ['0000.neobinz-part', 'set.par2'], 'in fremden Ordnern wird nichts gelöscht');
    } finally {
      await engine.stop();
    }
  });
});
