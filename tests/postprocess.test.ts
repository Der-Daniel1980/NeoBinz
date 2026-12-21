import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import {
  buildCommand, buildPar2Args, clearPar2CapsCache, detectPar2Caps, findFirstVolumes, findTools, interpretPar2,
  parseCaps, removeEscapingEntries, runPostProcess, runTool, splitCommandLine, volumesOf,
} from '../src/postprocess.ts';
import type { FoundTools, PostConfig, PostJob, PostStage } from '../src/types.ts';

const PAR2 = process.env.NEOBINZ_TEST_PAR2 ?? (process.platform === 'win32' ? fileURLToPath(new URL('../tools/par2/par2.exe', import.meta.url)) : 'par2');
const HAVE_PAR2 = existsSync(PAR2);
const temps: string[] = [];
async function tmp(): Promise<string> {
  const d = await mkdtemp(join(os.tmpdir(), 'neobinz-pp-'));
  temps.push(d);
  return d;
}
after(async () => { for (const d of temps) await rm(d, { recursive: true, force: true }).catch(() => {}); });

const baseCfg: PostConfig = { par2: true, extract: true, deleteArchives: true, deletePar2: true, stripRootFolder: true, script: '' };

// Fake "7z": ein Node-Skript. Archivinhalt ist JSON {password?, files:{name:inhalt}}.
const FAKE_7Z = `
import fs from 'node:fs';
import path from 'node:path';
const a = process.argv.slice(2);
const out = (a.find((x) => x.startsWith('-o')) || '-o.').slice(2);
const pw = (a.find((x) => x.startsWith('-p')) || '-p-').slice(2);
const file = a[a.indexOf('--') + 1];
console.log('Fake7z args: ' + a.join(' '));
if (process.env.FAKE_THREADS_LOG) fs.appendFileSync(process.env.FAKE_THREADS_LOG, a.join(' ') + '\\n');
let spec;
try { spec = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { console.log('ERROR: Cannot open file as archive'); process.exit(2); }
if (spec.password && spec.password !== pw) { console.log('ERROR: Wrong password : x'); process.exit(2); }
for (const [name, content] of Object.entries(spec.files)) {
  const p = path.join(out, name);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, content);
}
if (spec.warn) process.exit(1);
`;

async function fakeTools(): Promise<{ tools: FoundTools; root: string }> {
  const root = await tmp();
  const script = join(root, 'fake7z.mjs');
  await writeFile(script, FAKE_7Z);
  return { tools: { par2: null, sevenZip: script, unrar: null }, root };
}

async function job(files: Record<string, string | Buffer>): Promise<{ job: PostJob; root: string }> {
  const root = await tmp();
  const dir = join(root, 'dl');
  await mkdir(dir);
  for (const [n, c] of Object.entries(files)) await writeFile(join(dir, n), c);
  return { job: { id: 'j1', name: 'Testjob', dir, targetDir: join(root, 'out'), password: null }, root };
}

const run = (j: PostJob, cfg: PostConfig, tools: FoundTools, stages: PostStage[] = [], logs: string[] = []) =>
  runPostProcess(j, cfg, tools, (m) => logs.push(m), (s) => stages.push(s));

describe('findFirstVolumes', () => {
  it('erkennt erste Volumes', () => {
    const names = [
      'a.rar', 'a.r00', 'a.r01',
      'b.part01.rar', 'b.part02.rar', 'b.part10.rar',
      'c.part1.rar', 'c.part2.rar',
      'd.part001.rar', 'd.part002.rar',
      'e.7z', 'f.7z.001', 'f.7z.002', 'g.zip', 'h.zip.001', 'h.zip.002',
      'movie.mkv', 'x.nfo', 'i.PART01.RAR', 'j.part11.rar',
    ];
    assert.deepEqual(findFirstVolumes(names), ['a.rar', 'b.part01.rar', 'c.part1.rar', 'd.part001.rar', 'e.7z', 'f.7z.001', 'g.zip', 'h.zip.001', 'i.PART01.RAR']);
  });
  it('liefert nichts ohne Archive und ignoriert reine .r00-Reste', () => {
    assert.deepEqual(findFirstVolumes(['a.mkv', 'b.nfo', 'c.r00', 'c.r01']), []);
  });
  it('volumesOf', () => {
    const all = ['a.rar', 'a.r00', 'a.r01', 'ab.rar', 'b.part01.rar', 'b.part02.rar', 'f.7z.001', 'f.7z.002', 'f.7z.003', 'g.zip', 'x.nfo'];
    assert.deepEqual(volumesOf('a.rar', all), ['a.rar', 'a.r00', 'a.r01']);
    assert.deepEqual(volumesOf('b.part01.rar', all), ['b.part01.rar', 'b.part02.rar']);
    assert.deepEqual(volumesOf('f.7z.001', all), ['f.7z.001', 'f.7z.002', 'f.7z.003']);
    assert.deepEqual(volumesOf('g.zip', all), ['g.zip']);
  });
});

describe('splitCommandLine', () => {
  it('trennt quote-bewusst', () => {
    assert.deepEqual(splitCommandLine('a b  "c d" \'e f\' g"h i"j'), ['a', 'b', 'c d', 'e f', 'gh ij']);
    assert.deepEqual(splitCommandLine('"C:\\Program Files\\x.exe" --dir {dir}'), ['C:\\Program Files\\x.exe', '--dir', '{dir}']);
    assert.deepEqual(splitCommandLine('  '), []);
    assert.deepEqual(splitCommandLine('x ""'), ['x', '']);
  });
});

describe('par2-Fähigkeiten', () => {
  it('parseCaps', () => {
    const turbo = parseCaps('par2cmdline-turbo version 1.1.1\n', '  -m<n>    : Memory\n  -t<n>    : threads\n  -T<n>    : files in parallel\n');
    assert.deepEqual([turbo.threads, turbo.fileThreads, turbo.memory], [true, true, true]);
    const old = parseCaps('par2cmdline version 0.4\n', 'usage: par2 ...\n');
    assert.deepEqual([old.threads, old.fileThreads, old.memory], [false, false, false]);
    const mid = parseCaps('par2cmdline version 0.8.1\n', '  -t<n> : threads\n');
    assert.deepEqual([mid.threads, mid.fileThreads], [true, false]);
  });
  it('buildPar2Args setzt -t, -T und -m passend', () => {
    const caps = { threads: true, fileThreads: true, memory: true, version: '' };
    const a = buildPar2Args(caps, 'v', '/x/a.par2', { cores: 16, freeMem: 8 * 1024 ** 3 });
    assert.deepEqual(a, ['v', '-t16', '-T8', '-m2048', '--', '/x/a.par2']);
    assert.ok(buildPar2Args(caps, 'r', 'f', { cores: 4, freeMem: 64 * 1024 ** 3 }).includes('-m4096'));
    assert.ok(buildPar2Args(caps, 'r', 'f', { cores: 4, freeMem: 64 * 1024 ** 3 }).includes('-T4'));
    const none = buildPar2Args({ threads: false, fileThreads: false, memory: false, version: '' }, 'v', 'f');
    assert.deepEqual(none, ['v', '--', 'f']);
  });
  it('interpretPar2', () => {
    assert.equal(interpretPar2(0, 'All files are correct').state, 'ok');
    assert.equal(interpretPar2(1, 'Repair is required.').state, 'repairable');
    assert.equal(interpretPar2(2, 'Repair is not possible.').state, 'impossible');
  });
  it('erkennt Fähigkeiten des echten par2-Binaries', { skip: !HAVE_PAR2 && 'par2-Binary fehlt' }, async () => {
    clearPar2CapsCache();
    const caps = await detectPar2Caps(PAR2);
    assert.equal(caps.threads, true);
    assert.equal(caps.fileThreads, true);
    assert.match(caps.version, /par2cmdline/i);
    assert.equal(detectPar2Caps(PAR2), detectPar2Caps(PAR2), 'Ergebnis ist gecacht');
    const args = buildPar2Args(caps, 'v', 'x.par2');
    assert.ok(args.includes(`-t${os.availableParallelism()}`));
    assert.ok(args.includes(`-T${Math.min(os.availableParallelism(), 8)}`));
  });
});

describe('findTools', () => {
  it('nutzt konfigurierte Pfade zuerst', async () => {
    const d = await tmp();
    const p = join(d, 'mypar2.exe');
    await writeFile(p, 'x');
    const t = await findTools({ par2: p, sevenZip: '', unrar: join(d, 'gibtsnicht') });
    assert.equal(t.par2, p);
    assert.ok(t.unrar === null || t.unrar !== join(d, 'gibtsnicht'));
  });
  it('findet par2 in konfiguriertem Ordner', { skip: !HAVE_PAR2 && 'par2-Binary fehlt' }, async () => {
    const t = await findTools({ par2: join(PAR2, '..'), sevenZip: '', unrar: '' });
    assert.equal(t.par2?.toLowerCase(), PAR2.toLowerCase());
  });
});

describe('runTool / buildCommand', () => {
  it('führt .mjs über Node aus und sammelt Ausgabe', async () => {
    const d = await tmp();
    const s = join(d, 't.mjs');
    await writeFile(s, "console.log('hallo'); console.error('fehler'); process.exit(3);");
    assert.equal(buildCommand(s, ['a']).cmd, process.execPath);
    const logs: string[] = [];
    const r = await runTool(s, [], { log: (m) => logs.push(m) });
    assert.equal(r.code, 3);
    assert.ok(logs.some((l) => l.includes('hallo')) && logs.some((l) => l.includes('fehler')));
  });
  it('meldet fehlendes Programm ohne Absturz', async () => {
    const r = await runTool(join(os.tmpdir(), 'gibt-es-nicht-xyz.exe'), []);
    assert.equal(r.code, null);
    assert.ok(r.error);
  });
});

describe('runPostProcess ohne Archive', () => {
  it('verschiebt Dateien ins Ziel und löscht par2', async () => {
    const { job: j } = await job({ 'film.mkv': 'daten', 'film.nfo': 'info', 'film.par2': 'kein echtes par2' });
    const stages: PostStage[] = [];
    const r = await run(j, baseCfg, { par2: null, sevenZip: null, unrar: null }, stages);
    assert.equal(r.ok, true, r.message);
    assert.equal(r.finalDir, j.targetDir);
    assert.deepEqual((await readdir(j.targetDir)).sort(), ['film.mkv', 'film.nfo']);
    assert.ok(stages.includes('deobfuscate') && stages.includes('cleanup'));
    assert.equal(r.par2Verified, false, 'ohne par2-Werkzeug keine Prüfung');
  });
  it('verschiebt keine .neobinz-part-Reste ins Ziel', async () => {
    const { job: j } = await job({ 'film.mkv': 'daten', '0001.neobinz-part': 'halb' });
    const r = await run(j, baseCfg, { par2: null, sevenZip: null, unrar: null });
    assert.equal(r.ok, true, r.message);
    assert.deepEqual(await readdir(j.targetDir), ['film.mkv']);
    assert.deepEqual(await readdir(j.dir), ['0001.neobinz-part']);
  });
  it('führt Skript mit {dir} {name} {status} aus (ohne Shell)', async () => {
    const root = await tmp();
    const marker = join(root, 'marker.txt');
    const script = join(root, 's.mjs');
    await writeFile(script, `import fs from 'node:fs'; fs.writeFileSync(${JSON.stringify(marker)}, process.argv.slice(2).join('|'));`);
    const { job: j } = await job({ 'a.bin': 'x' });
    const cfg = { ...baseCfg, script: `"${process.execPath}" "${script}" "{dir}" {name} {status}` };
    const r = await run(j, cfg, { par2: null, sevenZip: null, unrar: null });
    assert.equal(r.ok, true);
    assert.equal(await readFile(marker, 'utf8'), `${j.targetDir}|Testjob|ok`);
  });
});

describe('runPostProcess mit Fake-7z', () => {
  it('entpackt, räumt auf, entfernt Wurzelordner', async () => {
    const { tools } = await fakeTools();
    const archive = JSON.stringify({ files: { 'Wurzel/film.mkv': 'video', 'Wurzel/sub/info.txt': 'i' } });
    const { job: j } = await job({ 'rel.part01.rar': archive, 'rel.part02.rar': 'rest', 'rel.par2': 'x', 'rel.nfo': 'n' });
    const stages: PostStage[] = [];
    const r = await run(j, baseCfg, tools, stages);
    assert.equal(r.ok, true, r.message);
    assert.deepEqual(r.extracted, ['rel.part01.rar']);
    assert.equal(r.finalDir, j.targetDir);
    // lose Dateien neben dem Archiv (nfo) kommen wie im Zweig ohne Archive mit ins Ziel (0.6.1, K2)
    assert.deepEqual((await readdir(j.targetDir)).sort(), ['film.mkv', 'rel.nfo', 'sub']);
    // Archive + par2 weg, Download-Ordner leer und entfernt
    assert.equal(existsSync(j.dir), false);
    assert.ok(stages.includes('extract'));
  });

  it('cleanupAll: löscht nach Erfolg den ganzen Download-Ordner (auch nfo und Unterordner)', async () => {
    const { tools } = await fakeTools();
    const archive = JSON.stringify({ files: { 'film.mkv': 'video' } });
    const { job: j } = await job({ 'rel.part01.rar': archive, 'rel.part02.rar': 'rest', 'rel.par2': 'x', 'rel.nfo': 'n', 'rel.sfv': 's' });
    await mkdir(join(j.dir, 'Sample'), { recursive: true });
    await writeFile(join(j.dir, 'Sample', 'sample.mkv'), 'x');
    const r = await run(j, { ...baseCfg, cleanupAll: true }, tools);
    assert.equal(r.ok, true, r.message);
    assert.deepEqual((await readdir(j.targetDir)).sort(), ['film.mkv', 'rel.nfo', 'rel.sfv']);
    assert.equal(existsSync(j.dir), false, 'Download-Ordner weg');
  });

  for (const cleanupAll of [false, true]) {
    it(`lose Datei neben einem Archiv kommt mit ins Ziel (${cleanupAll ? 'mit' : 'ohne'} cleanupAll)`, async () => {
      const { tools } = await fakeTools();
      const { job: j } = await job({ 'movie.mkv': 'video', 'subs.7z': JSON.stringify({ files: { 'subs.srt': 'hallo' } }), 'movie.par2': 'p' });
      const r = await run(j, { ...baseCfg, cleanupAll }, tools);
      assert.equal(r.ok, true, r.message);
      assert.deepEqual((await readdir(j.targetDir)).sort(), ['movie.mkv', 'subs.srt']);
      assert.equal(await readFile(join(j.targetDir, 'movie.mkv'), 'utf8'), 'video');
      assert.equal(existsSync(j.dir), false, 'Download-Ordner leer und entfernt');
    });
  }

  it('0.6.4: cleanupAll mit nicht fertiggestellter Datei → Download-Ordner samt par2 und .neobinz-part bleibt', async () => {
    const { tools } = await fakeTools();
    const archive = JSON.stringify({ files: { 'film.mkv': 'video' } });
    const { job: j } = await job({ 'rel.7z': archive, 'rel.par2': 'x', 'rest.bin.neobinz-part': 'halb', 'rel.nfo': 'n' });
    const r = await run({ ...j, unfinishedFiles: true }, { ...baseCfg, cleanupAll: true }, tools);
    assert.equal(r.ok, true, r.message);
    assert.deepEqual((await readdir(j.targetDir)).sort(), ['film.mkv', 'rel.nfo']);
    assert.deepEqual((await readdir(j.dir)).sort(), ['rel.7z', 'rel.par2', 'rest.bin.neobinz-part'], 'nichts gelöscht');
  });

  it('0.6.4: fehlende Artikel ohne par2-Bestätigung → par2-Dateien und Archive bleiben (auch ohne cleanupAll)', async () => {
    const { tools } = await fakeTools();
    const archive = JSON.stringify({ files: { 'film.mkv': 'video' } });
    const { job: j } = await job({ 'rel.7z': archive, 'rel.par2': 'x' });
    const r = await run({ ...j, missingArticles: true }, { ...baseCfg, par2: false, cleanupAll: false }, tools);
    assert.equal(r.ok, true, r.message);
    assert.equal(r.par2Verified, false);
    assert.deepEqual((await readdir(j.dir)).sort(), ['rel.7z', 'rel.par2']);
  });

  it('0.6.4: fehlende Artikel, Download-Ordner nach dem Verschieben leer → wird trotzdem entfernt', async () => {
    const { tools } = await fakeTools();
    const { job: j } = await job({ 'film.mkv': 'video' });
    const r = await run({ ...j, missingArticles: true, verifiedFiles: [] }, { ...baseCfg, par2: false, cleanupAll: true }, tools);
    assert.equal(r.ok, true, r.message);
    assert.equal(await readFile(join(j.targetDir, 'film.mkv'), 'utf8'), 'video');
    assert.equal(existsSync(j.dir), false, 'leerer Ordner entfernt');
  });

  it('cleanupAll: bei Fehler bleibt alles liegen', async () => {
    const { tools } = await fakeTools();
    const { job: j } = await job({ 'kaputt.rar': 'kein json', 'rel.nfo': 'n' });
    const r = await run(j, { ...baseCfg, cleanupAll: true }, tools);
    assert.equal(r.ok, false);
    assert.deepEqual((await readdir(j.dir)).sort(), ['kaputt.rar', 'rel.nfo']);
  });

  it('behält Wurzelordner, wenn stripRootFolder aus ist, und Archive, wenn deleteArchives aus ist', async () => {
    const { tools } = await fakeTools();
    const { job: j } = await job({ 'a.rar': JSON.stringify({ files: { 'Wurzel/f.txt': 'x' } }), 'a.r00': 'x' });
    const r = await run(j, { ...baseCfg, stripRootFolder: false, deleteArchives: false }, tools);
    assert.equal(r.ok, true, r.message);
    assert.deepEqual(await readdir(j.targetDir), ['Wurzel']);
    assert.deepEqual((await readdir(j.dir)).sort(), ['a.r00', 'a.rar']);
  });

  it('entpackt verschachtelte Archive (ein Durchgang) und löscht das innere Archiv', async () => {
    const { tools } = await fakeTools();
    const inner = JSON.stringify({ files: { 'echt.txt': 'inhalt' } });
    const outer = JSON.stringify({ files: { 'inner.7z': inner, 'beilage.txt': 'b' } });
    const { job: j } = await job({ 'outer.rar': outer });
    const r = await run(j, baseCfg, tools);
    assert.equal(r.ok, true, r.message);
    assert.deepEqual(r.extracted, ['outer.rar', 'inner.7z']);
    assert.deepEqual((await readdir(j.targetDir)).sort(), ['beilage.txt', 'echt.txt']);
  });

  it('übergibt Passwort bzw. -p- und -mmt=on', async () => {
    const { tools, root } = await fakeTools();
    const logFile = join(root, 'args.log');
    process.env.FAKE_THREADS_LOG = logFile;
    try {
      const enc = JSON.stringify({ password: 'geheim', files: { 'a.txt': 'x' } });
      const { job: j } = await job({ 'z.7z': enc });
      j.password = 'geheim';
      const r = await run(j, baseCfg, tools);
      assert.equal(r.ok, true, r.message);
      const args = await readFile(logFile, 'utf8');
      assert.match(args, /-mmt=on/);
      assert.match(args, /-pgeheim/);
      const { job: j2 } = await job({ 'y.7z': JSON.stringify({ files: { 'b.txt': 'x' } }) });
      await run(j2, baseCfg, tools);
      assert.match(await readFile(logFile, 'utf8'), /-p- /);
    } finally {
      delete process.env.FAKE_THREADS_LOG;
    }
  });

  it('meldet falsches Passwort und räumt nicht auf', async () => {
    const { tools } = await fakeTools();
    const enc = JSON.stringify({ password: 'geheim', files: { 'a.txt': 'x' } });
    const { job: j } = await job({ 'z.7z': enc, 'z.par2': 'p' });
    j.password = 'falsch';
    const r = await run(j, baseCfg, tools);
    assert.equal(r.ok, false);
    assert.equal(r.message, 'Falsches Passwort');
    assert.equal(r.finalDir, j.dir);
    assert.deepEqual((await readdir(j.dir)).sort(), ['z.7z', 'z.par2']);
  });

  it('behandelt Exit-Code 1 (Warnung) als Erfolg, Code 2 als Fehler', async () => {
    const { tools } = await fakeTools();
    const { job: j } = await job({ 'w.zip': JSON.stringify({ warn: true, files: { 'a.txt': 'x' } }) });
    assert.equal((await run(j, baseCfg, tools)).ok, true);
    const { job: j2 } = await job({ 'bad.zip': 'kein json', 'bad.par2': 'x' });
    const r2 = await run(j2, baseCfg, tools);
    assert.equal(r2.ok, false);
    assert.match(r2.message, /Entpacken fehlgeschlagen: bad\.zip/);
    assert.ok((await readdir(j2.dir)).includes('bad.zip'));
  });

  it('meldet fehlenden Entpacker', async () => {
    const { job: j } = await job({ 'a.rar': 'x' });
    const r = await run(j, baseCfg, { par2: null, sevenZip: null, unrar: null });
    assert.equal(r.ok, false);
    assert.match(r.message, /Entpacker/);
  });

  it('ohne extract werden Archive wie normale Dateien verschoben', async () => {
    const { tools } = await fakeTools();
    const { job: j } = await job({ 'a.rar': 'x' });
    const r = await run(j, { ...baseCfg, extract: false }, tools);
    assert.equal(r.ok, true);
    assert.deepEqual(await readdir(j.targetDir), ['a.rar']);
  });
});

describe('Path-Traversal-Schutz', () => {
  it('entfernt Verknüpfungen, die aus dem Zielordner herausführen', async () => {
    const root = await tmp();
    const outside = join(root, 'outside');
    const target = join(root, 'target');
    await mkdir(outside);
    await mkdir(target);
    await writeFile(join(outside, 'geheim.txt'), 's');
    await writeFile(join(target, 'ok.txt'), 'ok');
    try {
      await symlink(outside, join(target, 'link'), 'junction');
    } catch { return; /* keine Rechte für Links → Test nicht möglich */ }
    const logs: string[] = [];
    const bad = await removeEscapingEntries(target, (m) => logs.push(m));
    assert.equal(bad.length, 1);
    assert.deepEqual(await readdir(target), ['ok.txt']);
    assert.ok(existsSync(join(outside, 'geheim.txt')), 'Ziel der Verknüpfung bleibt unangetastet');
    assert.ok(logs.length > 0);
  });
  it('lässt normale Dateien in Ruhe', async () => {
    const root = await tmp();
    await mkdir(join(root, 'a', 'b'), { recursive: true });
    await writeFile(join(root, 'a', 'b', 'f.txt'), 'x');
    assert.deepEqual(await removeEscapingEntries(root, () => {}), []);
  });
});

describe('runPostProcess mit echtem par2', { skip: !HAVE_PAR2 && 'par2-Binary fehlt' }, () => {
  async function makeJob(): Promise<{ j: PostJob; data: Record<string, Buffer> }> {
    const data: Record<string, Buffer> = {
      'Film.Name.mkv': randomBytes(400_000),
      'Film.Name.nfo': randomBytes(6_000),
      'extra.bin': randomBytes(60_000),
    };
    const { job: j } = await job(data);
    const c = spawnSync(PAR2, ['c', '-q', '-s20000', '-r40', '--', 'Film.Name.par2', ...Object.keys(data)], { cwd: j.dir, encoding: 'utf8' });
    assert.equal(c.status, 0, c.stdout + c.stderr);
    return { j, data };
  }
  const tools = (): FoundTools => ({ par2: PAR2, sevenZip: null, unrar: null });

  it('intakter Satz: verifiziert und verschiebt', async () => {
    const { j, data } = await makeJob();
    const logs: string[] = [];
    const stages: PostStage[] = [];
    const r = await run(j, baseCfg, tools(), stages, logs);
    assert.equal(r.ok, true, r.message);
    assert.equal(r.repaired, false);
    assert.equal(r.par2Verified, true, 'par2 meldete „alles korrekt“');
    assert.ok(stages.includes('verify') && !stages.includes('repair'));
    for (const [n, b] of Object.entries(data)) assert.deepEqual(await readFile(join(j.targetDir, n)), b);
    assert.ok(logs.some((l) => /-t\d+/.test(l) || /Threads/.test(l)), 'Thread-Info wird geloggt');
  });

  it('repariert beschädigte und fehlende Dateien', async () => {
    const { j, data } = await makeJob();
    const mkv = join(j.dir, 'Film.Name.mkv');
    const damaged = Buffer.from(data['Film.Name.mkv']);
    for (let i = 0; i < 50; i++) damaged[1000 + i * 37] ^= 0xff;
    await writeFile(mkv, damaged);
    await rm(join(j.dir, 'extra.bin'));
    const stages: PostStage[] = [];
    const r = await run(j, baseCfg, tools(), stages);
    assert.equal(r.ok, true, r.message);
    assert.equal(r.repaired, true);
    assert.equal(r.par2Verified, true, 'Reparatur erfolgreich');
    assert.ok(stages.includes('repair'));
    assert.deepEqual((await readdir(j.targetDir)).sort(), ['Film.Name.mkv', 'Film.Name.nfo', 'extra.bin']);
    for (const [n, b] of Object.entries(data)) assert.deepEqual(await readFile(join(j.targetDir, n)), b, n);
  });

  it('meldet nicht reparierbare Schäden und lässt Dateien liegen', async () => {
    const { j } = await makeJob();
    await rm(join(j.dir, 'Film.Name.mkv'));
    await rm(join(j.dir, 'extra.bin'));
    // Recovery-Volumes entfernen → keine Chance
    for (const f of await readdir(j.dir)) if (/\.vol/i.test(f)) await rm(join(j.dir, f));
    const r = await run(j, baseCfg, tools());
    assert.equal(r.ok, false);
    assert.match(r.message, /nicht möglich|fehlgeschlagen/);
    assert.equal(r.finalDir, j.dir);
    assert.ok((await readdir(j.dir)).includes('Film.Name.nfo'));
  });

  it('deobfuskiert, repariert und entpackt in einem Lauf', async () => {
    const { j, data } = await makeJob();
    const { rename } = await import('node:fs/promises');
    await rename(join(j.dir, 'Film.Name.mkv'), join(j.dir, randomBytes(8).toString('hex')));
    const r = await run(j, baseCfg, tools());
    assert.equal(r.ok, true, r.message);
    assert.ok(r.renamed.some((x) => x.to === 'Film.Name.mkv'));
    assert.deepEqual(await readFile(join(j.targetDir, 'Film.Name.mkv')), data['Film.Name.mkv']);
  });
});

describe('Fortschrittsanzeige der Nachbearbeitung', () => {
  it('par2-Ausgabe → Gesamtfortschritt über alle Dateien', async () => {
    const { par2ProgressParser, percentIn } = await import('../src/postprocess.ts');
    const seen: Array<[number | null, string]> = [];
    const feed = par2ProgressParser((p, d) => seen.push([p, d]));
    feed('Loading: 55.0%\r');
    feed('There are 4 recoverable files and 0 other files.\r\n');
    feed('Scanning: "a.rar": 50.0%\r');
    feed('Target: "a.rar" - found.\r\nScanning: "b.rar": 50.0%\r');
    feed('Target: "b.rar" - damaged. Found 3 of 4 data blocks.\r\n');
    feed('Repairing: 42.5%\r');
    assert.deepEqual(seen.map(([p]) => (p === null ? null : Math.round(p))), [null, 13, 38, 50, 43]);
    assert.equal(seen[0][1], 'Lade Reparaturdaten');
    assert.equal(seen[2][1], 'Prüfe Datei 2 von 4');
    assert.equal(seen[4][1], 'Repariere');
    assert.equal(percentIn('\b\b\b\b  7% 2 - film.mkv\b\b\b\b 63% 3 - film.mkv'), 63);
    assert.equal(percentIn('Everything is Ok'), null);
  });

  it('par2-Zeilen, die über zwei Blöcke verteilt ankommen, zählen trotzdem', async () => {
    const { par2ProgressParser } = await import('../src/postprocess.ts');
    const seen: Array<number | null> = [];
    const feed = par2ProgressParser((v) => seen.push(v === null ? null : Math.round(v)));
    feed('There are 2 recover');
    feed('able files and 0 other files.\r\nTarget: "a.r');
    feed('ar" - found.\r\n');
    assert.deepEqual(seen, [50]);
  });

  it('meldet echten Fortschritt beim Prüfen und Entpacken', { skip: !HAVE_PAR2 && 'par2-Binary fehlt' }, async () => {
    const { findTools } = await import('../src/postprocess.ts');
    const found = await findTools({ par2: PAR2, sevenZip: '', unrar: '' });
    if (!found.sevenZip) return; // ohne 7-Zip nur der Parser-Test
    const dir = await mkdtemp(join(os.tmpdir(), 'nb-prog-'));
    const target = await mkdtemp(join(os.tmpdir(), 'nb-prog-out-'));
    try {
      await writeFile(join(dir, 'inhalt.bin'), randomBytes(12 * 1024 * 1024));
      assert.equal(spawnSync(found.sevenZip, ['a', '-v3m', '-mx0', 'paket.7z', 'inhalt.bin'], { cwd: dir }).status, 0);
      await rm(join(dir, 'inhalt.bin'));
      const vols = (await readdir(dir)).filter((n) => n.startsWith('paket.7z.'));
      assert.equal(spawnSync(PAR2, ['c', '-q', '-q', '-r5', '-s262144', 'paket.par2', ...vols], { cwd: dir }).status, 0);
      const progress: Array<{ stage: PostStage | null; p: number | null; d?: string }> = [];
      let stage: PostStage | null = null;
      const r = await runPostProcess(
        { id: 'p', name: 'paket', dir, targetDir: target, password: null },
        { par2: true, extract: true, deleteArchives: true, deletePar2: true, stripRootFolder: false, script: '' },
        found, () => {}, (s) => { stage = s; }, (p, d) => progress.push({ stage, p, d }),
      );
      assert.equal(r.ok, true, r.message);
      const verify = progress.filter((x) => x.stage === 'verify' && x.p !== null).map((x) => x.p!);
      const extract = progress.filter((x) => x.stage === 'extract' && x.p !== null).map((x) => x.p!);
      assert.ok(verify.length > 0, 'Prüf-Fortschritt gemeldet');
      assert.ok(Math.max(...verify) >= 99, `Prüfen erreicht 100 % (max ${Math.max(...verify)})`);
      assert.ok(extract.length > 0, 'Entpack-Fortschritt gemeldet');
      assert.ok(progress.some((x) => x.stage === 'extract' && /Entpacke paket\.7z/.test(x.d ?? '')), 'Archivname in der Anzeige');
      for (let i = 1; i < verify.length; i++) assert.ok(verify[i] >= verify[i - 1] - 0.01, `Prüf-Fortschritt läuft nicht rückwärts: ${JSON.stringify(progress.filter((x) => x.stage === 'verify'))}`);
    } finally {
      await rm(dir, { recursive: true, force: true });
      await rm(target, { recursive: true, force: true });
    }
  });
});
