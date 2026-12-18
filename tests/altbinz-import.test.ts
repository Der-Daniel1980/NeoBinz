import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseServersAbz, parseIni, importAltBinz } from '../src/altbinz-import.ts';
import { defaultConfig, normalizeServer } from '../src/config.ts';

function lp(s: string): Buffer {
  const b = Buffer.alloc(4);
  b.writeUInt32LE(Buffer.byteLength(s, 'latin1'));
  return Buffer.concat([b, Buffer.from(s, 'latin1')]);
}

function serversAbz(list: Array<[string, string, string, string, string, string]>): Buffer {
  const parts: Buffer[] = [Buffer.from('Ver'), Buffer.from([6, list.length, 0, 0, 0, 1])];
  for (const [name, host, port, conns, user, pass] of list) {
    parts.push(lp(name), lp(host), lp(port), lp(conns), Buffer.from([1]), lp(user), lp(pass), Buffer.from([1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]));
  }
  return Buffer.concat(parts);
}

test('servers.abz: Server ohne Passwort', () => {
  const buf = serversAbz([
    ['Haupt', 'news.example.com', '563', '50', 'alice', 'X'.repeat(28)],
    ['Block', 'block.example.eu', '443', '20', 'bob', 'Y'.repeat(32)],
  ]);
  const s = parseServersAbz(buf);
  assert.equal(s.length, 2);
  assert.deepEqual(s[0], { name: 'Haupt', host: 'news.example.com', port: 563, connections: 50, username: 'alice' });
  assert.equal(s[1].host, 'block.example.eu');
  assert.ok(!JSON.stringify(s).includes('XXXX'), 'Passwort nie übernommen');
});

test('servers.abz: Müll wird nicht als Server erkannt', () => {
  assert.deepEqual(parseServersAbz(Buffer.from('Ver\x06\x00\x00\x00\x00 kaputt')), []);
});

test('INI-Parser', () => {
  const ini = parseIni('[A]\r\nx=1\r\n; Kommentar\r\n[B]\r\ny=C:\\Pfad mit = Zeichen\r\n');
  assert.equal(ini.get('A')!.get('x'), '1');
  assert.equal(ini.get('B')!.get('y'), 'C:\\Pfad mit = Zeichen');
});

test('importAltBinz: Ordner, Nachbearbeitung, Server', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ab-'));
  writeFileSync(join(dir, 'config.abz'), [
    '[Basic]', 'DownloadDir=E:\\DL', 'NZBDir=C:\\nzb', 'MonitorFolderForNZBfiles=1', 'TempDir=C:\\Temp',
    '[Unrar]', 'AutoUnrar=1', 'RemoveLevel1Dir=1', 'DeleteUnraredFiles=0', 'UnrarToDifferentDir=1', 'UnrarDifferentDir=F:\\Fertig',
    '[PAR2]', 'PAR2checking=1', 'PAR2Repairing=1', 'CleanupAfterPAR2Repairing=1', '',
  ].join('\r\n'), 'latin1');
  writeFileSync(join(dir, 'servers.abz'), serversAbz([['Haupt', 'news.example.com', '563', '50', 'alice', 'geheim-verschluesselt']]));
  const base = defaultConfig();
  base.servers = [normalizeServer({ name: 'schon da', host: 'other.example.org' })];
  const r = await importAltBinz(base, dir);
  assert.equal(r.found, true);
  assert.equal(r.config.downloadDir, 'E:\\DL');
  assert.equal(r.config.completeDir, 'F:\\Fertig');
  assert.equal(r.config.watchDir, 'C:\\nzb');
  assert.equal(r.config.post.stripRootFolder, true);
  assert.equal(r.config.post.deleteArchives, false);
  assert.equal(r.config.servers.length, 2);
  const s = r.config.servers[1];
  assert.equal(s.ssl, true);
  assert.equal(s.password, '');
  assert.equal(s.username, 'alice');
  // erneuter Import fügt den Server nicht doppelt hinzu
  const r2 = await importAltBinz(r.config, dir);
  assert.equal(r2.config.servers.length, 2);
});

test('importAltBinz: nichts vorhanden', async () => {
  const r = await importAltBinz(defaultConfig(), join(tmpdir(), 'gibt-es-nicht-' + Date.now()));
  assert.equal(r.found, false);
});
