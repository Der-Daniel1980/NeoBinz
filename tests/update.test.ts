// Prüft den eingebauten Updater mit fertigen Testbauten gegen einen nachgemachten GitHub-Server auf diesem Rechner.
// Testbauten vorher anlegen (0.90.0 alt, 0.90.1 neu, 0.90.2 scheitert bei der Probe, 0.90.3 stürzt beim Start ab):
//   Windows: build\build-windows-rust.ps1 -TestVersion 0.90.0 (0.90.1; 0.90.2 -TestCrash probe; 0.90.3 -TestCrash start)
//   Linux:   NEOBINZ_TEST_VERSION=0.90.0 [NEOBINZ_TEST_CRASH=…] sh build/linux/build-linux-rust.sh
//   NEOBINZ_UPDATE_DIR=dist/test-update node --test tests/update.test.ts
// Die Testbauten benutzen unter Windows einen eigenen Eintrag „NeoBinzUpdateTest“; ein vorhandenes NeoBinz bleibt unberührt.
import assert from 'node:assert/strict';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, cpSync, existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { createServer as tcpServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, before, test } from 'node:test';

const { defaultConfig } = await import('./helpers/config.ts');

const win = process.platform === 'win32';
const DIR = process.env.NEOBINZ_UPDATE_DIR ? resolve(process.env.NEOBINZ_UPDATE_DIR) : '';
const [OLD, NEW, BAD_PROBE, BAD_START] = ['0.90.0', '0.90.1', '0.90.2', '0.90.3'];
const pack = (v: string) => (win ? `NeoBinz-Setup-${v}.exe` : `neobinz-${v}-linux-x64.tar.gz`);
const EXE = win ? 'NeoBinz.exe' : 'neobinz';
const skip = !DIR || ![OLD, NEW, BAD_PROBE, BAD_START].every((v) => existsSync(join(DIR, pack(v)))) ? 'NEOBINZ_UPDATE_DIR mit Testbauten nicht gesetzt' : false;

const root = skip ? '' : mkdtempSync(join(tmpdir(), 'neobinz-update-'));
const template = join(root, 'vorlage');
const app = join(root, 'NeoBinz');
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');

// ---------------------------------------------------------------- nachgemachtes GitHub
interface Fake { version: string; tag?: string; prerelease?: boolean; sums?: 'ok' | 'falsch' | 'fehlt'; cut?: boolean; slow?: boolean }
let fake: Fake = { version: OLD };
let requests: { url: string; agent: string; headers: string[] }[] = [];
let github: Server;
const packed = new Map<string, Buffer>(); // nur einmal lesen: /mnt/c meldet in WSL bei vielen Lesern sonst ENOMEM
const packData = (v: string) => packed.get(v) ?? packed.set(v, readFileSync(join(DIR, pack(v)))).get(v)!;
let githubPort = 0;
function startGithub(): Promise<void> {
  github = createServer(async (req, res) => {
    requests.push({ url: req.url!, agent: String(req.headers['user-agent']), headers: Object.keys(req.headers) });
    const v = fake.version, name = pack(v), data = packData(v);
    if (req.url === '/repos/Der-Daniel1980/NeoBinz/releases/latest') {
      const assets = [{ name, size: data.length }, ...(fake.sums === 'fehlt' ? [] : [{ name: 'SHA256SUMS', size: 100 }])];
      res.setHeader('Content-Type', 'application/json');
      return res.end(JSON.stringify({ tag_name: fake.tag ?? `v${v}`, draft: false, prerelease: !!fake.prerelease, assets }));
    }
    if (req.url === `/Der-Daniel1980/NeoBinz/releases/download/v${v}/SHA256SUMS` && fake.sums !== 'fehlt') {
      return res.end(`${'1'.repeat(64)}  anderes.zip\n${fake.sums === 'falsch' ? '0'.repeat(64) : sha(data)}  ${name}\n`);
    }
    if (req.url === `/Der-Daniel1980/NeoBinz/releases/download/v${v}/${name}`) {
      res.setHeader('Content-Length', data.length);
      if (fake.cut) { res.write(data.subarray(0, data.length / 2)); await sleep(100); return res.destroy(); }
      return res.end(data);
    }
    res.statusCode = 404;
    res.end();
  });
  return new Promise((r) => github.listen(githubPort, '127.0.0.1', () => { githubPort = (github.address() as { port: number }).port; r(); }));
}
const stopGithub = () => new Promise<void>((r) => { github.closeAllConnections(); github.close(() => r()); });

// ---------------------------------------------------------------- Programm
const PORT = Number(process.env.NEOBINZ_TEST_PORT0) || (win ? 7520 : 7540);
let data = '';
const kids: ChildProcess[] = [];
const base = (port = PORT) => `http://127.0.0.1:${port}`;
const env = () => ({ ...process.env, NEOBINZ_UPDATE_TEST_URL: `http://127.0.0.1:${githubPort}` });
function launch(args: string[] = [], port = PORT, dir = data): ChildProcess {
  const p = spawn(join(app, EXE), ['--no-window', '--data', dir, '--port', String(port), ...args], { stdio: 'ignore', env: env() });
  kids.push(p);
  return p;
}
async function api(method: string, path: string, port = PORT): Promise<any> {
  const r = await fetch(base(port) + path, { method, headers: { 'X-NeoBinz': '1' } });
  const j: any = await r.json();
  if (!r.ok) throw new Error(`HTTP ${r.status}: ${j.error}`);
  return j;
}
const version = async (port = PORT): Promise<string | null> => {
  try { return ((await (await fetch(`${base(port)}/api/ping`, { signal: AbortSignal.timeout(2000) })).json()) as any).version; } catch { return null; }
};
async function until<T>(what: string, f: () => Promise<T> | T, ms = 60_000): Promise<NonNullable<T>> {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    const v = await f();
    if (v) return v as NonNullable<T>;
    await sleep(100);
  }
  throw new Error(`${what}: Zeit abgelaufen; Stand: ${existsSync(statusFile()) ? readFileSync(statusFile(), 'utf8') : '–'}`);
}
const running = (v: string, port = PORT) => until(`Version ${v} läuft`, async () => (await version(port)) === v);
const gone = (p: ChildProcess) => until('Programm beendet', () => p.exitCode !== null || p.signalCode !== null);
const statusFile = () => join(app, 'update', 'status.json');
const status = () => (existsSync(statusFile()) ? JSON.parse(readFileSync(statusFile(), 'utf8')) : {});
const packages = () => readdirSync(join(app, 'update')).filter((n) => /setup|linux-x64/i.test(n));
const fileVersion = () => spawnSync(join(app, EXE), ['--version'], { encoding: 'utf8' }).stdout.trim();
/** Alle Programmdateien ohne den Ordner des Updaters, mit Prüfsumme. */
function files(dir: string, rel = ''): Record<string, string> {
  const out: Record<string, string> = {};
  for (const e of readdirSync(join(dir, rel), { withFileTypes: true })) {
    const r = rel ? `${rel}/${e.name}` : e.name;
    if (r === 'update') continue;
    if (e.isDirectory()) Object.assign(out, files(dir, r)); else out[r] = sha(readFileSync(join(dir, r)));
  }
  return out;
}
async function stopAll() {
  for (const port of [PORT, PORT + 1]) if (await version(port)) { try { await api('POST', '/api/shutdown', port); } catch { /* schon weg */ } }
  for (const p of kids.splice(0)) { try { await until('Ende', () => p.exitCode !== null || p.signalCode !== null, 15_000); } catch { p.kill('SIGKILL'); } }
  await until('Port frei', async () => !(await version()));
}
const userFiles: Record<string, string> = {};
/** Frischer Ausgangszustand: alte Version installiert, Nutzerdaten im Datenordner und im Programmordner. */
async function fresh(f: Fake, tweak?: (c: any) => void) {
  await stopAll();
  for (let i = 0; ; i++) { try { rmSync(app, { recursive: true, force: true }); break; } catch (e) { if (i > 40) throw e; await sleep(250); } }
  cpSync(template, app, { recursive: true });
  fake = f; requests = [];
  data = mkdtempSync(join(root, 'daten-'));
  const cfg: any = defaultConfig();
  Object.assign(cfg, { downloadDir: join(data, 'inc'), completeDir: join(data, 'done'), minFreeSpaceMB: 0, servers: [] });
  Object.assign(cfg.ui, { port: PORT, openWindow: false, autoUpdate: true });
  tweak?.(cfg);
  writeFileSync(join(data, 'config.json'), JSON.stringify(cfg, null, 2));
  mkdirSync(join(app, 'daten'));
  for (const p of [join(app, 'daten', 'eigene.txt'), join(data, 'eigene.txt')]) { userFiles[p] = `gehört dem Nutzer ${Math.random()}`; writeFileSync(p, userFiles[p]); }
  userFiles.config = cfg.ui.apiKey;
}
function userDataUntouched() {
  for (const p of [join(app, 'daten', 'eigene.txt'), join(data, 'eigene.txt')]) assert.equal(readFileSync(p, 'utf8'), userFiles[p]);
  const c = JSON.parse(readFileSync(join(data, 'config.json'), 'utf8'));
  assert.deepEqual([c.ui.apiKey, c.ui.port, c.downloadDir], [userFiles.config, PORT, join(data, 'inc')]);
}
const ready = (v: string) => until(`${v} vorgemerkt`, () => status().pending?.version === v && packages().length === 1);
const searched = () => until('gesucht', async () => { const u = await api('GET', '/api/update'); return u.phase === 'idle' && (u.lastCheck || u.error) ? u : null; });

before(async () => {
  if (skip) return;
  await startGithub();
  if (win) {
    const r = spawnSync(join(DIR, pack(OLD)), ['/S', `/D=${app}`, '/NOSTART', '/NODESKTOP', '/NOASSOC', '/NONZBLNK']);
    assert.equal(r.status, 0, 'Setup der alten Version');
  } else {
    const r = spawnSync('tar', ['xzf', join(DIR, pack(OLD)), '-C', root]);
    assert.equal(r.status, 0, 'tar');
    cpSync(join(root, `neobinz-${OLD}-linux-x64`, 'neobinz'), app, { recursive: true });
  }
  cpSync(app, template, { recursive: true });
});
after(async () => {
  if (skip) return;
  await stopAll();
  await stopGithub();
  if (win) { // räumt auch Startmenü und Eintrag unter „Installierte Apps“ wieder weg
    cpSync(template, app, { recursive: true });
    spawnSync(join(app, 'Uninstall.exe'), ['/S']);
  }
  await sleep(1500);
  try { rmSync(root, { recursive: true, force: true }); } catch { /* Windows hält evtl. noch Dateien */ }
});

test('gleiche, ältere und Vorabversion: nichts laden; Anfrage ohne Nutzerdaten', { skip }, async () => {
  await fresh({ version: OLD });
  launch();
  await running(OLD);
  const u = await searched();
  assert.deepEqual([u.latest, u.ready, u.error, u.canInstall], [null, null, null, true]);
  for (const f of [{ version: OLD, tag: 'v0.8.12' }, { version: NEW, prerelease: true }, { version: NEW, tag: `v${NEW}-node` }, { version: NEW, tag: 'v0.90.1-beta' }]) {
    fake = f;
    const r = await api('POST', '/api/update/check');
    assert.deepEqual([r.latest, r.ready], [null, null], JSON.stringify(f));
  }
  assert.ok(requests.every((r) => r.url === '/repos/Der-Daniel1980/NeoBinz/releases/latest'), JSON.stringify(requests));
  assert.ok(requests.every((r) => r.agent === `NeoBinz/${OLD}`));
  assert.deepEqual([...new Set(requests.flatMap((r) => r.headers))].filter((h) => !['host', 'user-agent', 'accept', 'accept-encoding', 'connection'].includes(h)), []);
  await assert.rejects(api('POST', '/api/update/install'), /409/);
  // höchstens einmal täglich: ein Neustart fragt nicht noch einmal
  const n = requests.length;
  await stopAll();
  launch();
  await running(OLD);
  await sleep(3000);
  assert.equal(requests.length, n);
});

test('falsche oder fehlende Prüfsumme und abgebrochener Download ändern nichts', { skip }, async () => {
  await fresh({ version: NEW, sums: 'falsch' });
  const original = files(app);
  launch();
  await running(OLD);
  const u = await searched();
  assert.match(u.error, /Prüfsumme .* stimmt nicht/);
  fake = { version: NEW, sums: 'fehlt' };
  await assert.rejects(api('POST', '/api/update/check'), /Prüfsummen/);
  fake = { version: NEW, cut: true };
  await assert.rejects(api('POST', '/api/update/check'));
  assert.equal(status().pending ?? null, null);
  assert.deepEqual(packages(), []);
  await stopAll();
  assert.deepEqual(files(app), original);
  assert.equal(fileVersion(), OLD);
  // danach klappt es ganz normal
  fake = { version: NEW };
  launch();
  await running(OLD);
  assert.equal((await api('POST', '/api/update/check')).ready, NEW);
});

test('kein Internet: Programm läuft still weiter und fragt später wieder', { skip }, async () => {
  await fresh({ version: NEW });
  await stopGithub();
  try {
    launch();
    await running(OLD);
    const u = await searched();
    assert.match(u.error, /nicht erreichbar/);
    assert.equal(u.lastCheck, 0, 'zählt nicht als heutige Suche');
    assert.equal(await version(), OLD);
  } finally { await startGithub(); }
});

test('Schalter aus: keine Suche von selbst, „Jetzt suchen“ meldet nur', { skip }, async () => {
  await fresh({ version: NEW }, (c) => { c.ui.autoUpdate = false; });
  launch();
  await running(OLD);
  await sleep(2500);
  assert.equal(requests.length, 0);
  const u = await api('POST', '/api/update/check');
  assert.deepEqual([u.latest, u.ready], [NEW, null]);
  assert.deepEqual(packages(), []);
});

test('laden im Hintergrund, einspielen beim Beenden, einmal melden, Nutzerdaten unverändert', { skip }, async () => {
  await fresh({ version: NEW });
  const p = launch();
  await running(OLD);
  await ready(NEW);
  assert.equal(fileVersion(), OLD, 'während der Arbeit bleibt alles, wie es ist');
  assert.equal((await api('POST', '/api/shutdown?update=1')).installing, NEW);
  await gone(p);
  assert.equal(fileVersion(), NEW);
  assert.equal(await version(), null, 'nach „Beenden“ startet nichts von selbst');
  assert.deepEqual(packages(), []);
  assert.equal(spawnSync(join(app, 'update', 'alt', EXE), ['--version'], { encoding: 'utf8' }).stdout.trim(), OLD, 'alte Version aufgehoben');
  if (!win) assert.equal(statSync(join(app, EXE)).mode & 0o777, 0o755);
  launch();
  await running(NEW);
  await until('Meldung', async () => (await api('GET', '/api/update')).updatedTo === NEW);
  await api('POST', '/api/update/seen');
  assert.equal((await api('GET', '/api/update')).updatedTo, null);
  userDataUntouched();
});

test('Beenden durch einen Installer spielt nichts ein; der nächste Start tut es', { skip }, async () => {
  await fresh({ version: NEW });
  const p = launch();
  await running(OLD);
  await ready(NEW);
  await api('POST', '/api/shutdown');
  await gone(p);
  assert.equal(fileVersion(), OLD);
  launch();
  await running(NEW);
  userDataUntouched();
});

test('„Jetzt aktualisieren“ startet die neue Version; laufende KI-Schnittstelle stört nicht', { skip }, async () => {
  await fresh({ version: NEW }, (c) => { c.ui.autoUpdate = false; });
  launch();
  await running(OLD);
  const mcp = spawn(join(app, EXE), ['--mcp', '--data', data, '--port', String(PORT)], { stdio: ['pipe', 'ignore', 'ignore'], env: env() });
  try {
    assert.equal((await api('POST', '/api/update/install')).installing, NEW);
    await running(NEW);
    await until('bestätigt', () => status().trial === null && status().updatedTo === NEW);
    assert.equal(mcp.exitCode, null, 'KI-Schnittstelle läuft weiter');
    userDataUntouched();
  } finally { mcp.kill(); }
});

test('während eines Downloads wird nichts eingespielt', { skip }, async () => {
  // Server, der annimmt und nie antwortet: Der Job bleibt aktiv
  const hang = tcpServer((s) => s.on('error', () => {}));
  await new Promise<void>((r) => hang.listen(0, '127.0.0.1', r));
  const { serverConfig } = await import('./helpers/config.ts');
  await fresh({ version: NEW }, (c) => { c.servers = [serverConfig({ name: 'S', port: (hang.address() as { port: number }).port, priority: 0 })]; });
  try {
    launch();
    await running(OLD);
    await ready(NEW);
    const nzb = '<?xml version="1.0"?><nzb xmlns="http://www.newzbin.com/DTD/2003/nzb"><file poster="a" date="1" subject="&quot;a.bin&quot; yEnc (1/1)"><groups><group>a.b.test</group></groups><segments><segment bytes="100" number="1">x@y</segment></segments></file></nzb>';
    const r = await fetch(`${base()}/api/add?name=a.nzb`, { method: 'POST', headers: { 'X-NeoBinz': '1', 'Content-Type': 'application/x-nzb' }, body: nzb });
    assert.ok(r.ok);
    await assert.rejects(api('POST', '/api/update/install'), /409.*Download/);
    assert.equal(await version(), OLD);
    await api('POST', '/api/pause');
    await until('frei', async () => { try { return (await api('POST', '/api/update/install')).installing; } catch { return null; } }, 30_000);
    await running(NEW);
    assert.equal((await api('GET', '/api/state')).queue.length, 1, 'Warteschlange bleibt');
  } finally { hang.close(); }
});

for (const [bad, what] of [[BAD_PROBE, 'scheitert bei der Probe'], [BAD_START, 'stürzt beim Start ab']]) {
  test(`neue Version ${what}: zurück zur alten und nie wieder versuchen`, { skip }, async () => {
    await fresh({ version: bad });
    const original = files(app);
    launch();
    await running(OLD);
    await ready(bad);
    await api('POST', '/api/update/install');
    await until('als unbrauchbar gemerkt', () => status().bad?.includes(bad));
    await running(OLD);
    const u = await api('GET', '/api/update');
    assert.deepEqual([u.ready, u.latest], [null, null]);
    assert.match(u.error, new RegExp(bad));
    requests = [];
    await assert.rejects(api('POST', '/api/update/check'), /übersprungen/);
    assert.equal(requests.length, 1, 'wird nicht noch einmal geladen');
    await stopAll();
    assert.deepEqual(files(app), original);
    userDataUntouched();
    // eine spätere Version kommt trotzdem an, sofern sie höher ist als die laufende
    fake = { version: NEW };
    launch();
    await running(OLD);
    assert.equal((await api('POST', '/api/update/check')).ready, NEW);
  });
}

test('neue Version stürzt erst nach dem Beenden-Update beim Start ab: der nächste Start bringt die alte', { skip }, async () => {
  await fresh({ version: BAD_START });
  const p = launch();
  await running(OLD);
  await ready(BAD_START);
  await api('POST', '/api/shutdown?update=1');
  await gone(p);
  assert.equal(fileVersion(), BAD_START);
  await gone(launch());
  launch();
  await running(OLD);
  assert.ok(status().bad.includes(BAD_START));
  userDataUntouched();
});

test('zwei Instanzen: nur eine darf, und nur allein', { skip }, async () => {
  await fresh({ version: NEW });
  const second = mkdtempSync(join(root, 'zweite-'));
  cpSync(join(data, 'config.json'), join(second, 'config.json'));
  const a = launch();
  await running(OLD);
  await ready(NEW);
  await until('zweite läuft', async () => { launch([], PORT + 1, second); await sleep(2500); return version(PORT + 1); });
  await api('POST', '/api/shutdown?update=1');
  await gone(a);
  assert.equal(fileVersion(), OLD, 'die andere läuft noch');
  assert.equal(await version(PORT + 1), OLD);
  await api('POST', '/api/shutdown?update=1', PORT + 1);
  await until('eingespielt', () => fileVersion() === NEW && !existsSync(join(app, 'update', 'tausch.txt')));
});

test('Absturz mitten im Einspielen: es bleibt immer ein startfähiges Programm', { skip }, async () => {
  const seen = new Set<string>();
  for (const delay of win ? [0, 300, 700, 1200] : [0, 60, 150, 300, 600]) {
    await fresh({ version: NEW });
    const p = launch();
    await running(OLD);
    await ready(NEW);
    await api('POST', '/api/shutdown?update=1');
    await until('beendet', async () => !(await version()));
    await sleep(delay);
    // wie ein Stromausfall: Programm und (Windows) das von ihm gestartete Setup sofort weg
    if (p.exitCode === null) {
      if (win) spawnSync('taskkill', ['/F', '/T', '/PID', String(p.pid)]); else p.kill('SIGKILL');
    }
    await sleep(300);
    seen.add(`${existsSync(join(app, 'update', 'tausch.txt')) ? 'im Tausch' : 'ohne Protokoll'} ${fileVersion()}`);
    assert.ok([OLD, NEW].includes(fileVersion()), `Programm startfähig nach ${delay} ms`);
    launch();
    await running(NEW);
    userDataUntouched();
  }
  console.log(`  Abbruchstellen: ${[...seen].join(', ')}`);
});

test('Abbruch an jeder Stelle des Tauschs: der nächste Start räumt vollständig auf', { skip }, async () => {
  // echte neue Fassung besorgen und dann die Zwischenstände von Hand herstellen
  await fresh({ version: NEW });
  const p = launch();
  await running(OLD);
  await ready(NEW);
  await api('POST', '/api/shutdown?update=1');
  await gone(p);
  const next = join(root, 'neu');
  cpSync(app, next, { recursive: true, filter: (s) => !s.startsWith(join(app, 'update')) && !s.startsWith(join(app, 'daten')) });
  const names = readdirSync(next).filter((n) => n !== EXE);
  for (const [stage, want] of [['halb', OLD], ['vor dem Programm', OLD], ['Programm doppelt', OLD], ['Programm ersetzt', NEW]] as const) {
    await fresh({ version: OLD });
    const up = join(app, 'update'), neu = join(up, 'neu'), alt = join(up, 'alt');
    mkdirSync(alt, { recursive: true });
    cpSync(next, neu, { recursive: true });
    writeFileSync(join(up, 'tausch.txt'), `vor\n${names.join('\n')}\n${EXE}\n`);
    for (const n of stage === 'halb' ? names.slice(0, 2) : names) { renameSync(join(app, n), join(alt, n)); renameSync(join(neu, n), join(app, n)); }
    if (stage.startsWith('Programm')) linkSync(join(app, EXE), join(alt, EXE));
    if (stage === 'Programm ersetzt') renameSync(join(neu, EXE), join(app, EXE));
    launch();
    await running(want);
    await stopAll();
    const own = { 'daten/eigene.txt': files(app)['daten/eigene.txt'] };
    assert.deepEqual(files(app), { ...files(want === OLD ? template : next), ...own }, stage);
    assert.ok(!existsSync(join(up, 'tausch.txt')) && !existsSync(neu), stage);
    userDataUntouched();
  }
});

test('nicht selbst installiert oder Ordner nicht beschreibbar: nur Hinweis', { skip: skip || (win ? false : process.getuid!() === 0 ? 'als root gibt es keinen Schreibschutz' : false) }, async () => {
  await fresh({ version: NEW });
  const original = files(app);
  rmSync(join(app, win ? 'Uninstall.exe' : 'neobinz-mime.xml'));
  const check = async () => {
    launch();
    await running(OLD);
    const u = await searched();
    assert.deepEqual([u.canInstall, u.latest, u.ready], [false, NEW, null]);
    assert.equal(u.url, `https://github.com/Der-Daniel1980/NeoBinz/releases/tag/v${NEW}`);
    assert.equal(requests.length, 1, 'nur die Suche, kein Download');
    await assert.rejects(api('POST', '/api/update/install'), /409/);
    await stopAll();
  };
  await check();
  if (!win) {
    await fresh({ version: NEW });
    chmodSync(app, 0o555);
    try { await check(); } finally { chmodSync(app, 0o755); }
    assert.deepEqual(files(app), { ...original, 'daten/eigene.txt': files(app)['daten/eigene.txt'] });
  }
});

test('Testadresse steckt nur in Testbauten', { skip: process.env.NEOBINZ_BIN ? false : 'NEOBINZ_BIN nicht gesetzt' }, () => {
  assert.ok(!readFileSync(process.env.NEOBINZ_BIN!).includes('NEOBINZ_UPDATE_TEST_URL'));
});
