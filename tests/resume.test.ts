// Fortsetzen nach Abbruch und Übernahme schon vorhandener Dateien.
import { fileURLToPath } from 'node:url';
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { spawnSync } from 'node:child_process';

const home = mkdtempSync(join(tmpdir(), 'neobinz-resume-'));
process.env.NEOBINZ_HOME = join(home, 'data');

const { Engine } = await import('../src/engine.ts');
const { defaultConfig, normalizeServer } = await import('../src/config.ts');
const { startMockNntp } = await import('./helpers/mock-nntp.ts');
const { makeTestRelease } = await import('./helpers/make-nzb.ts');

const PAR2 = process.env.NEOBINZ_TEST_PAR2 ?? (process.platform === 'win32' ? fileURLToPath(new URL('../tools/par2/par2.exe', import.meta.url)) : 'par2');
const hasPar2 = existsSync(PAR2) || spawnSync(PAR2, ['-V']).status === 0;

const mocks: Array<{ close(): Promise<void> }> = [];
after(async () => { for (const m of mocks) await m.close(); });

async function waitFor(fn: () => boolean, ms = 30_000): Promise<void> {
  const t0 = Date.now();
  while (!fn()) {
    if (Date.now() - t0 > ms) throw new Error('Zeitüberschreitung');
    await new Promise((r) => setTimeout(r, 20));
  }
}

function makeCfg(port: number, sub: string) {
  process.env.NEOBINZ_HOME = join(home, sub, 'data');
  const cfg = defaultConfig();
  cfg.downloadDir = join(home, sub, 'inc');
  cfg.completeDir = join(home, sub, 'done');
  cfg.minFreeSpaceMB = 0;
  cfg.tools.par2 = hasPar2 ? PAR2 : '';
  cfg.servers = [normalizeServer({ name: 'S', host: '127.0.0.1', port, ssl: false, connections: 2, priority: 0, username: 'u', password: 'p' })];
  return cfg;
}

test('Neustart mitten im Download: lädt nur die fehlenden Artikel', async () => {
  const data = randomBytes(2_000_000);
  const rel = makeTestRelease([{ name: 'gross.bin', data }], { segmentSize: 50_000 });
  const srv = await startMockNntp({ articles: rel.articles, username: 'u', password: 'p', latencyMs: 15 });
  mocks.push(srv);
  const cfg = makeCfg(srv.port, 'restart');

  const e1 = new Engine(cfg);
  await e1.start();
  await e1.addNzb(rel.nzbXml, 'Neustart.nzb');
  await waitFor(() => srv.stats.bodyRequests >= 15);
  await e1.stop(); // wie Beenden/Absturz mit gespeichertem Zustand
  const firstRun = srv.stats.bodyRequests;
  assert.ok(firstRun < rel.articles.size, 'erster Lauf war noch nicht fertig');

  const e2 = new Engine(makeCfg(srv.port, 'restart'));
  await e2.start();
  try {
    await waitFor(() => e2.history.length === 1);
    const h = e2.history[0];
    assert.equal(h.status, 'done', h.message + '\n' + h.log.join('\n'));
    assert.ok(readFileSync(join(h.path, 'gross.bin')).equals(data), 'Datei vollständig und korrekt');
    const total = srv.stats.bodyRequests;
    // höchstens die beim Stopp laufenden Artikel werden doppelt geladen
    assert.ok(total <= rel.articles.size + 4, `${total} Anfragen für ${rel.articles.size} Artikel`);
  } finally {
    await e2.stop();
  }
});

test('vorhandene Dateien eines früheren Versuchs werden per MD5 geprüft und übernommen', { skip: !hasPar2 && 'par2 fehlt' }, async () => {
  const src = mkdtempSync(join(home, 'src-'));
  const a = randomBytes(600_000), b = randomBytes(600_000);
  writeFileSync(join(src, 'teil.part1.bin'), a);
  writeFileSync(join(src, 'teil.part2.bin'), b);
  const r = spawnSync(PAR2, ['c', '-q', '-q', '-r10', '-n1', '-s65536', 'teil.par2', 'teil.part1.bin', 'teil.part2.bin'], { cwd: src });
  assert.equal(r.status, 0, 'par2 create');
  const files = [
    { name: 'teil.part1.bin', data: a },
    { name: 'teil.part2.bin', data: b },
    ...readdirSync(src).filter((n) => n.endsWith('.par2')).map((n) => ({ name: n, data: readFileSync(join(src, n)) })),
  ];
  const rel = makeTestRelease(files, { segmentSize: 50_000, obfuscate: true });
  const srv = await startMockNntp({ articles: rel.articles, username: 'u', password: 'p' });
  mocks.push(srv);
  const cfg = makeCfg(srv.port, 'adopt');

  // Reste eines früheren Versuchs: part1 korrekt, part2 beschädigt, dazu die par2-Indexdatei
  const old = join(cfg.downloadDir, 'Uebernahme.altesid');
  mkdirSync(old, { recursive: true });
  writeFileSync(join(old, 'teil.part1.bin'), a);
  const broken = Buffer.from(b); broken[300_000] ^= 0xff;
  writeFileSync(join(old, 'teil.part2.bin'), broken);
  writeFileSync(join(old, 'teil.par2'), readFileSync(join(src, 'teil.par2')));

  const engine = new Engine(cfg);
  await engine.start();
  try {
    await engine.addNzb(rel.nzbXml, 'Uebernahme.nzb');
    await waitFor(() => engine.history.length === 1);
    const h = engine.history[0];
    assert.equal(h.status, 'done', h.message + '\n' + h.log.join('\n'));
    assert.ok(readFileSync(join(h.path, 'teil.part1.bin')).equals(a), 'part1 korrekt');
    assert.ok(readFileSync(join(h.path, 'teil.part2.bin')).equals(b), 'part2 neu geladen und korrekt');
    assert.ok(h.log.some((l: string) => /teil\.part1\.bin: schon vorhanden/.test(l)), h.log.join('\n'));
    assert.ok(!h.log.some((l: string) => /teil\.part2\.bin: schon vorhanden/.test(l)), 'beschädigte Datei nicht übernommen');
    // part1 hat 12 Artikel – davon wurde nur der erste geladen
    const segsA = Math.ceil(a.length / 50_000);
    assert.ok(srv.stats.bodyRequests <= rel.articles.size - segsA + 1, `${srv.stats.bodyRequests} von ${rel.articles.size} Artikeln geladen`);
    assert.ok(!existsSync(join(old, 'teil.part1.bin')), 'übernommene Datei wurde verschoben');
    assert.ok(existsSync(join(old, 'teil.part2.bin')), 'beschädigte Datei bleibt unangetastet liegen');
    assert.ok(!h.log.some((l: string) => /zweite Prüfung übersprungen/.test(l)), 'neu geladene Datei → par2 muss laufen');
  } finally {
    await engine.stop();
  }
});

test('alles schon vorhanden: nur Kennungen laden, par2 nicht ein zweites Mal', { skip: !hasPar2 && 'par2 fehlt' }, async () => {
  const src = mkdtempSync(join(home, 'src-'));
  const a = randomBytes(400_000), b = randomBytes(400_000);
  writeFileSync(join(src, 'voll.part1.bin'), a);
  writeFileSync(join(src, 'voll.part2.bin'), b);
  const r = spawnSync(PAR2, ['c', '-q', '-q', '-r10', '-n1', '-s65536', 'voll.par2', 'voll.part1.bin', 'voll.part2.bin'], { cwd: src });
  assert.equal(r.status, 0, 'par2 create');
  const files = [
    { name: 'voll.part1.bin', data: a },
    { name: 'voll.part2.bin', data: b },
    ...readdirSync(src).filter((n) => n.endsWith('.par2')).map((n) => ({ name: n, data: readFileSync(join(src, n)) })),
  ];
  const rel = makeTestRelease(files, { segmentSize: 50_000, obfuscate: true });
  const srv = await startMockNntp({ articles: rel.articles, username: 'u', password: 'p' });
  mocks.push(srv);
  const cfg = makeCfg(srv.port, 'adoptall');
  // eigener Ordner eines früheren Versuchs (<Name>.<12 Hex>): darf aufgeräumt werden – fremde Ordner nie (A5)
  const old = join(cfg.downloadDir, 'Komplett.0123456789ab');
  mkdirSync(old, { recursive: true });
  writeFileSync(join(old, 'voll.part1.bin'), a);
  writeFileSync(join(old, 'voll.part2.bin'), b);
  writeFileSync(join(old, 'voll.par2'), readFileSync(join(src, 'voll.par2')));

  const engine = new Engine(cfg);
  await engine.start();
  try {
    await engine.addNzb(rel.nzbXml, 'Komplett.nzb');
    await waitFor(() => engine.history.length === 1);
    const h = engine.history[0];
    assert.equal(h.status, 'done', h.message + '\n' + h.log.join('\n'));
    assert.ok(readFileSync(join(h.path, 'voll.part1.bin')).equals(a));
    assert.ok(readFileSync(join(h.path, 'voll.part2.bin')).equals(b));
    assert.ok(h.log.some((l: string) => /zweite Prüfung übersprungen/.test(l)), h.log.join('\n'));
    assert.ok(!h.log.some((l: string) => /\[par2\]/.test(l)), 'par2 lief nicht');
    await new Promise((r) => setTimeout(r, 400));
    assert.equal(engine.history.length, 1, 'Job wurde nur einmal nachbearbeitet');
    assert.ok(!existsSync(old), 'Ordner des früheren Versuchs (nur noch par2) wurde weggeräumt');
  } finally {
    await engine.stop();
  }
});

test('ohne Reste: kein Prüfaufwand, normaler Download', async () => {
  const data = randomBytes(300_000);
  const rel = makeTestRelease([{ name: 'klein.bin', data }], { segmentSize: 50_000 });
  const srv = await startMockNntp({ articles: rel.articles, username: 'u', password: 'p' });
  mocks.push(srv);
  const engine = new Engine(makeCfg(srv.port, 'plain'));
  await engine.start();
  try {
    await engine.addNzb(rel.nzbXml, 'Normal.nzb');
    await waitFor(() => engine.history.length === 1);
    assert.equal(engine.history[0].status, 'done');
    assert.equal(srv.stats.bodyRequests, rel.articles.size);
    assert.ok(!engine.history[0].log.some((l: string) => /Vorhandene Dateien/.test(l)));
  } finally {
    await engine.stop();
  }
});

test('Verbindungslimit des Anbieters (502) ist kein Passwortfehler: Download läuft mit den erlaubten Verbindungen weiter', async () => {
  const data = randomBytes(1_500_000);
  const rel = makeTestRelease([{ name: 'limit.bin', data }], { segmentSize: 50_000 });
  // generische 502-Antwort ohne Hinweis auf das Limit – wie bei manchen Anbietern
  const srv = await startMockNntp({ articles: rel.articles, username: 'u', password: 'p', maxConnections: 2, latencyMs: 5 });
  mocks.push(srv);
  const cfg = makeCfg(srv.port, 'limit');
  cfg.servers[0].connections = 4;
  const engine = new Engine(cfg);
  await engine.start();
  try {
    await engine.addNzb(rel.nzbXml, 'Limit.nzb');
    await waitFor(() => engine.history.length === 1, 60_000);
    const h = engine.history[0];
    assert.equal(h.status, 'done', h.message + '\n' + h.log.join('\n'));
    assert.ok(readFileSync(join(h.path, 'limit.bin')).equals(data));
    assert.ok(srv.stats.limitRejects > 0, 'Limit wurde tatsächlich ausgelöst');
    const st = engine.state();
    assert.equal(st.servers[0].lastError, null, 'kein bleibender Hinweis „Passwort falsch“');
  } finally {
    await engine.stop();
  }
});

test('Speicherplatz: Job startet nicht, wenn der Platz nicht reicht – geht weiter, sobald Platz frei ist oder „Trotzdem laden“', async () => {
  const dataA = randomBytes(400_000), dataB = randomBytes(300_000);
  const relA = makeTestRelease([{ name: 'a.bin', data: dataA }], { segmentSize: 50_000 });
  const relB = makeTestRelease([{ name: 'b.bin', data: dataB }], { segmentSize: 50_000 });
  const srv = await startMockNntp({ articles: new Map([...relA.articles, ...relB.articles]), username: 'u', password: 'p' });
  mocks.push(srv);
  const cfg = makeCfg(srv.port, 'space');
  const engine = new Engine(cfg);
  await engine.start();
  try {
    // Reserve größer als jede Platte → nichts passt
    cfg.minFreeSpaceMB = 1e12;
    const idA = await engine.addNzb(relA.nzbXml, 'Platz.A.nzb');
    let v = engine.state().queue.find((j) => j.id === idA)!;
    assert.equal(v.spaceBlocked, true);
    assert.match(v.spaceNote ?? '', /Nicht genug Speicherplatz \(benötigt ca\. .+, frei .+ auf /);
    await new Promise((r) => setTimeout(r, 800));
    assert.equal(srv.stats.bodyRequests, 0, 'kein Artikel geladen, solange der Platz fehlt');

    // Platz wird frei → läuft von selbst weiter
    cfg.minFreeSpaceMB = 0;
    await engine.evaluateSpace();
    await waitFor(() => engine.history.length === 1, 30_000);
    assert.equal(engine.history[0].status, 'done');
    assert.ok(readFileSync(join(engine.history[0].path, 'a.bin')).equals(dataA));

    // Wieder knapp → „Trotzdem laden“
    cfg.minFreeSpaceMB = 1e12;
    const idB = await engine.addNzb(relB.nzbXml, 'Platz.B.nzb');
    assert.equal(engine.state().queue.find((j) => j.id === idB)!.spaceBlocked, true);
    engine.ignoreSpace(idB);
    await waitFor(() => engine.history.length === 2, 30_000);
    cfg.minFreeSpaceMB = 0;
    assert.equal(engine.history[0].status, 'done');
    assert.ok(readFileSync(join(engine.history[0].path, 'b.bin')).equals(dataB));
  } finally {
    cfg.minFreeSpaceMB = 0;
    await engine.stop();
  }
});
