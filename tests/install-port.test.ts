// install.sh / uninstall.sh der Linux-Pakete (Rust und Node): Port der laufenden Instanz aus dem
// "ui"-Objekt der config.json lesen (nicht den NNTP-Port des ersten Servers) und nach /api/shutdown
// warten, bis sie nicht mehr antwortet. Geprüft wird der eingebettete Shell-Ausschnitt selbst.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, rmSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync, spawn } from 'node:child_process';
import { createServer, type Server } from 'node:http';

const scripts = ['../build/linux/build-linux-rust.sh', '../build/linux/build-linux.sh'].map((p) => readFileSync(new URL(p, import.meta.url), 'utf8'));
const hasSh = spawnSync('sh', ['-c', 'exit 0']).status === 0;
const hasCurl = spawnSync('curl', ['--version']).status === 0;
const skip = process.platform === 'win32' || !hasSh ? 'kein POSIX-sh' : false;

const home = mkdtempSync(join(tmpdir(), 'neobinz-install-'));
after(() => rmSync(home, { recursive: true, force: true }));

/** Alle Ausschnitte zwischen `# >>> <tag>` und `# <<< <tag>`. */
function blocks(text: string, tag: string): string[] {
  const out: string[] = [];
  const re = new RegExp(`^# >>> ${tag}\\b.*$([\\s\\S]*?)^# <<< ${tag}\\b.*$`, 'gm');
  for (const m of text.matchAll(re)) out.push(m[1]);
  return out;
}

const portBlocks = scripts.flatMap((s) => blocks(s, 'neobinz-port'));
const stopBlocks = scripts.flatMap((s) => blocks(s, 'neobinz-stop'));

// Ein falsches python3 vor dem PATH erzwingt den awk-Weg
const fakeBin = join(home, 'fakebin');
spawnSync('mkdir', ['-p', fakeBin]);
writeFileSync(join(fakeBin, 'python3'), '#!/bin/sh\nexit 127\n');
chmodSync(join(fakeBin, 'python3'), 0o755);
const hasPython = spawnSync('python3', ['-c', 'print(1)']).status === 0;

function readPort(cfgText: string | null, mode: 'python' | 'awk', block = portBlocks[0]): string {
  const dir = mkdtempSync(join(home, 'cfg-'));
  const cfg = join(dir, 'config.json');
  if (cfgText !== null) writeFileSync(cfg, cfgText);
  const env = { ...process.env, CFG: cfg, PATH: mode === 'awk' ? `${fakeBin}:${process.env.PATH}` : process.env.PATH };
  const r = spawnSync('sh', ['-c', `set -eu\n${block}\necho "$PORT"`], { env, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim();
}

// config.json wie sie NeoBinz schreibt: Server (NNTP-Port 563) stehen vor "ui"
const pretty = (uiPort: number) => JSON.stringify({
  downloadDir: '/tmp/x',
  servers: [{ id: 'a', name: 'News', host: 'news.example.invalid', port: 563, ssl: true }, { id: 'b', port: 119 }],
  indexers: [],
  ui: { host: '127.0.0.1', port: uiPort, openWindow: true, language: 'de' },
  post: { par2: true },
}, null, 2);

test('alle install-/uninstall-Teile enthalten denselben Ausschnitt', { skip }, () => {
  assert.equal(portBlocks.length, 4, 'je Skript install.sh + uninstall.sh');
  assert.equal(stopBlocks.length, 4);
  for (const b of portBlocks) assert.equal(b, portBlocks[0]);
  for (const b of stopBlocks) assert.equal(b, stopBlocks[0]);
  for (const s of scripts) assert.ok(!/sed -n 's\/\.\*"port"/.test(s), 'alte sed-Erkennung entfernt');
});

for (const mode of ['python', 'awk'] as const) {
  test(`Port aus "ui" statt NNTP-Port (${mode})`, { skip: skip || (mode === 'python' && !hasPython && 'python3 fehlt') }, () => {
    for (const b of portBlocks) assert.equal(readPort(pretty(6790), mode, b), '6790', 'nicht 563');
    assert.equal(readPort(pretty(7173), mode), '7173');
    // kompakt in einer Zeile: Server-Ports vor "ui" auf derselben Zeile zählen nicht
    assert.equal(readPort('{"servers":[{"port":563}],"ui":{"host":"127.0.0.1","port":7174}}', mode), '7174');
    // ohne "ui" bzw. ohne Datei: 6790
    assert.equal(readPort(JSON.stringify({ servers: [{ port: 563 }] }, null, 2), mode), '6790');
    assert.equal(readPort(null, mode), '6790');
  });
}

test('kaputtes JSON: awk-Rückfall liest trotzdem den ui-Port', { skip }, () => {
  const broken = pretty(7175).replace('"post"', '"post" oops');
  assert.equal(readPort(broken, 'python'), '7175');
});

/** Freier Port zwischen 7150 und 7199 (7100–7149 gehört rust-binary.test.ts). */
async function listenInRange(srv: Server): Promise<number> {
  for (let p = 7150; p <= 7199; p++) {
    const ok = await new Promise<boolean>((res) => {
      srv.once('error', () => res(false));
      srv.listen(p, '127.0.0.1', () => res(true));
    });
    if (ok) return p;
  }
  throw new Error('kein freier Port 7150–7199');
}

test('nach /api/shutdown wird gewartet, bis /api/ping nicht mehr antwortet', { skip: skip || (!hasCurl && 'curl fehlt') }, async () => {
  let shutdownAt = 0;
  let closedAt = 0;
  const srv = createServer((req, res) => {
    if (req.method === 'POST' && req.url === '/api/shutdown') {
      shutdownAt = Date.now();
      res.end('{"ok":true}');
      // wie NeoBinz: beendet sich erst nach einer Weile
      setTimeout(() => { srv.closeAllConnections(); srv.close(() => { closedAt = Date.now(); }); }, 2500);
      return;
    }
    if (req.url === '/api/ping') { res.end('{"app":"neobinz"}'); return; }
    res.statusCode = 404;
    res.end();
  });
  const port = await listenInRange(srv);
  const dir = mkdtempSync(join(home, 'stop-'));
  const cfg = join(dir, 'config.json');
  writeFileSync(cfg, pretty(port));
  const t0 = Date.now();
  const code = await new Promise<number | null>((res) => {
    const p = spawn('sh', ['-c', `set -eu\n${portBlocks[0]}\n${stopBlocks[0]}\necho "fertig $PORT"`], { env: { ...process.env, CFG: cfg }, stdio: 'ignore' });
    p.on('exit', res);
  });
  const t1 = Date.now();
  assert.equal(code, 0);
  assert.ok(shutdownAt > 0, 'shutdown wurde gesendet');
  assert.ok(closedAt > 0 && t1 >= closedAt, 'Skript wartet, bis die Instanz weg ist');
  assert.ok(t1 - t0 < 15_000, 'höchstens 15 s');
});

test('läuft keine Instanz, geht es sofort weiter', { skip: skip || (!hasCurl && 'curl fehlt') }, async () => {
  const srv = createServer();
  const port = await listenInRange(srv);
  await new Promise<void>((r) => srv.close(() => r())); // Port frei → Verbindung abgelehnt
  const dir = mkdtempSync(join(home, 'none-'));
  const cfg = join(dir, 'config.json');
  writeFileSync(cfg, pretty(port));
  const t0 = Date.now();
  const r = spawnSync('sh', ['-c', `set -eu\n${portBlocks[0]}\n${stopBlocks[0]}\necho ok`], { env: { ...process.env, CFG: cfg }, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout.trim(), 'ok');
  assert.ok(Date.now() - t0 < 5000);
});
