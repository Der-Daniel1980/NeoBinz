import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import {
  applyNzbMonkeyConfig, buildDesktopFile, buildMimeXml, buildWindowsCommandLine, buildWindowsRegistryCommands,
  configureNzbMonkey, findNzbMonkeyConfig, registerNzbHandler,
} from '../src/integration.ts';

const temps: string[] = [];
async function tmp(): Promise<string> {
  const d = await mkdtemp(join(os.tmpdir(), 'neobinz-int-'));
  temps.push(d);
  return d;
}
after(async () => { for (const d of temps) await rm(d, { recursive: true, force: true }).catch(() => {}); });

const OPTS = { host: '127.0.0.1', port: 6790, apiKey: 'abc123' };

const SAMPLE = `# NZB-Monkey Konfiguration
# Kommentar vorne

[GENERAL]
target = "EXECUTE,NZBGET" # alte Ziele
# debug = true
debug = false

[SABNZBD]
host = "192.168.1.5"
port = 8080 # Port
ssl = true
nzbkey = "alt"
# basepath = "/sab"

[NZBGET]
host = "x"
port = 6789
`;

describe('applyNzbMonkeyConfig', () => {
  it('ändert Werte, erhält Kommentare und fremde Abschnitte', () => {
    const out = applyNzbMonkeyConfig(SAMPLE, OPTS);
    assert.match(out, /^# NZB-Monkey Konfiguration\n# Kommentar vorne\n/);
    assert.match(out, /target = "SABNZBD" # alte Ziele\n/);
    assert.match(out, /# debug = true\ndebug = false\n/);
    assert.match(out, /host = "127\.0\.0\.1"\n/);
    assert.match(out, /port = 6790 # Port\n/);
    assert.match(out, /ssl = false\n/);
    assert.match(out, /nzbkey = "abc123"\n/);
    assert.match(out, /# basepath = "\/sab"\nbasepath = ""\naddpaused = false\n/); // fehlende Schlüssel am Abschnittsende
    assert.match(out, /\[NZBGET\]\nhost = "x"\nport = 6789\n/);
    // Reihenfolge der Abschnitte unverändert
    assert.ok(out.indexOf('[GENERAL]') < out.indexOf('[SABNZBD]') && out.indexOf('[SABNZBD]') < out.indexOf('[NZBGET]'));
    // Kommentare + Leerzeile vor [NZBGET] erhalten
    assert.match(out, /addpaused = false\n\n\[NZBGET\]/);
  });

  it('ist idempotent', () => {
    const once = applyNzbMonkeyConfig(SAMPLE, OPTS);
    assert.equal(applyNzbMonkeyConfig(once, OPTS), once);
  });

  it('erhält CRLF und BOM', () => {
    const crlf = '\uFEFF[GENERAL]\r\ntarget = "X"\r\n';
    const out = applyNzbMonkeyConfig(crlf, OPTS);
    assert.ok(out.startsWith('\uFEFF[GENERAL]\r\n'));
    assert.ok(!/[^\r]\n/.test(out.slice(1)), 'keine nackten LF in CRLF-Datei');
    assert.match(out, /target = "SABNZBD"\r\n/);
    assert.match(out, /\[SABNZBD\]\r\n/);
  });

  it('legt fehlende Abschnitte an und maskiert den Schlüssel', () => {
    const out = applyNzbMonkeyConfig('[OTHER]\nx = 1\n', { host: '0.0.0.0', port: 1, apiKey: 'a"b\\c' });
    assert.match(out, /^\[OTHER\]\nx = 1\n\n\[GENERAL\]\ntarget = "SABNZBD"\n\n\[SABNZBD\]\n/);
    assert.match(out, /host = "127\.0\.0\.1"/); // 0.0.0.0 ist kein Ziel
    assert.match(out, /nzbkey = "a\\"b\\\\c"/);
  });

  it('Abschnittsnamen sind nicht von der Schreibweise abhängig', () => {
    const out = applyNzbMonkeyConfig('[general]\nTarget = "A"\n[sabnzbd]\nHOST = "h"\n', OPTS);
    assert.match(out, /Target = "SABNZBD"/);
    assert.match(out, /HOST = "127\.0\.0\.1"/);
    assert.equal((out.match(/\[sabnzbd\]/gi) ?? []).length, 1);
  });
});

describe('configureNzbMonkey', () => {
  it('ändert vorhandene Datei, legt .bak an und erhält die Originalsicherung', async () => {
    const dir = await tmp();
    const p = join(dir, 'config.txt');
    await writeFile(p, SAMPLE);
    const msg = await configureNzbMonkey(p, OPTS);
    assert.match(msg, /konfiguriert/);
    assert.equal(await readFile(`${p}.bak`, 'utf8'), SAMPLE);
    const now = await readFile(p, 'utf8');
    assert.match(now, /target = "SABNZBD"/);
    // zweiter Lauf mit anderem Key: .bak bleibt das Original
    await configureNzbMonkey(p, { ...OPTS, apiKey: 'neu' });
    assert.equal(await readFile(`${p}.bak`, 'utf8'), SAMPLE);
    assert.match(await readFile(p, 'utf8'), /nzbkey = "neu"/);
    // dritter Lauf ohne Änderung
    assert.match(await configureNzbMonkey(p, { ...OPTS, apiKey: 'neu' }), /bereits/);
  });

  it('legt fehlende Datei samt Ordner an', async () => {
    const dir = await tmp();
    const p = join(dir, 'neu', 'ordner', 'nzb-monkey-go.conf');
    const msg = await configureNzbMonkey(p, OPTS);
    assert.match(msg, /neu angelegt/);
    const t = await readFile(p, 'utf8');
    assert.match(t, /\[GENERAL\]\r?\ntarget = "SABNZBD"/);
    assert.match(t, /\[SABNZBD\]/);
    for (const k of ['host = "127.0.0.1"', 'port = 6790', 'ssl = false', 'nzbkey = "abc123"', 'basepath = ""', 'addpaused = false']) assert.ok(t.includes(k), k);
    assert.ok(!existsSync(`${p}.bak`));
  });

  it('gibt Fehler als Meldung zurück statt zu werfen', async () => {
    const dir = await tmp();
    const msg = await configureNzbMonkey(dir, OPTS); // ein Ordner, keine Datei
    assert.match(msg, /fehlgeschlagen/);
  });
});

describe('findNzbMonkeyConfig', () => {
  it('Linux: ~/.config/nzb-monkey-go.conf', async () => {
    const home = await tmp();
    assert.equal(await findNzbMonkeyConfig({ platform: 'linux', home, env: {} }), null);
    await mkdir(join(home, '.config'));
    await writeFile(join(home, '.config', 'nzb-monkey-go.conf'), '');
    assert.equal(await findNzbMonkeyConfig({ platform: 'linux', home, env: {} }), join(home, '.config', 'nzb-monkey-go.conf'));
  });
  it('Windows: sucht in LOCALAPPDATA, Downloads und `where`', async () => {
    const home = await tmp();
    const local = join(home, 'Local');
    const run = async () => ({ code: 1, output: '' });
    assert.equal(await findNzbMonkeyConfig({ platform: 'win32', home, env: { LOCALAPPDATA: local, USERPROFILE: home }, run }), null);
    const dl = join(home, 'Downloads', 'nzb-monkey-go_1.2');
    await mkdir(dl, { recursive: true });
    await writeFile(join(dl, 'nzb-monkey-go.exe'), '');
    // nur exe: künftiger Konfigurationspfad
    assert.equal(await findNzbMonkeyConfig({ platform: 'win32', home, env: { LOCALAPPDATA: local, USERPROFILE: home }, run }), join(dl, 'config.txt'));
    // vorhandene Konfiguration an anderer Stelle hat Vorrang
    const prog = join(local, 'Programs', 'nzb-monkey-go');
    await mkdir(prog, { recursive: true });
    await writeFile(join(prog, 'config.txt'), '');
    assert.equal(await findNzbMonkeyConfig({ platform: 'win32', home, env: { LOCALAPPDATA: local, USERPROFILE: home }, run }), join(prog, 'config.txt'));
    // where
    const other = join(home, 'irgendwo');
    await mkdir(other);
    await writeFile(join(other, 'config.txt'), '');
    const run2 = async () => ({ code: 0, output: join(other, 'nzb-monkey-go.exe') + '\r\n' });
    assert.equal(await findNzbMonkeyConfig({ platform: 'win32', home: await tmp(), env: { USERPROFILE: await tmp() }, run: run2 }), join(other, 'config.txt'));
  });
});

describe('Dateizuordnung', () => {
  const launcher = { command: '/opt/neo binz/node', args: ['/opt/neo binz/src/main.ts', '--open'] };

  it('Desktop-Datei', () => {
    const d = buildDesktopFile(launcher);
    assert.match(d, /^\[Desktop Entry\]\n/);
    assert.match(d, /\nExec="\/opt\/neo binz\/node" "\/opt\/neo binz\/src\/main\.ts" --open %f\n/);
    assert.match(d, /\nMimeType=application\/x-nzb;\n/);
    assert.match(d, /\nTerminal=false\n/);
    assert.match(d, /\nType=Application\n/);
    assert.match(buildDesktopFile({ command: '/usr/bin/neobinz', args: [] }), /\nExec=\/usr\/bin\/neobinz %f\n/);
    assert.match(buildDesktopFile({ command: '/x', args: ['100%'] }), /Exec=\/x 100%% %f/);
  });

  it('MIME-XML', () => {
    const x = buildMimeXml();
    assert.match(x, /type="application\/x-nzb"/);
    assert.match(x, /<glob pattern="\*\.nzb"\/>/);
  });

  it('Windows-Registrierungsbefehle', () => {
    const l = { command: 'C:\\Program Files\\nodejs\\node.exe', args: ['C:\\Neo Binz\\src\\main.ts'] };
    assert.equal(buildWindowsCommandLine(l), '"C:\\Program Files\\nodejs\\node.exe" "C:\\Neo Binz\\src\\main.ts" "%1"');
    const cmds = buildWindowsRegistryCommands(l);
    assert.deepEqual(cmds[0], ['add', 'HKCU\\Software\\Classes\\.nzb', '/ve', '/d', 'NeoBinz.nzb', '/f']);
    assert.ok(cmds.some((c) => c[1] === 'HKCU\\Software\\Classes\\NeoBinz.nzb' && c[4] === 'NZB-Datei'));
    const open = cmds.find((c) => c[1].endsWith('shell\\open\\command'))!;
    assert.equal(open[4], buildWindowsCommandLine(l));
    assert.ok(cmds.every((c) => c[0] === 'add' && c.at(-1) === '/f' && c[1].startsWith('HKCU\\')), 'nur HKCU');
  });

  it('registerNzbHandler Windows ruft reg.exe pro Eintrag auf (Fake-Runner)', async () => {
    const calls: Array<[string, string[]]> = [];
    const msg = await registerNzbHandler({ command: 'node', args: ['m.ts'] }, {
      platform: 'win32', run: async (c, a) => { calls.push([c, a]); return { code: 0, output: '' }; },
    });
    assert.equal(calls.length, 5);
    assert.ok(calls.every(([c]) => c === 'reg.exe'));
    assert.match(msg, /NeoBinz/);
    const fail = await registerNzbHandler({ command: 'node', args: [] }, { platform: 'win32', run: async () => ({ code: 1, output: 'Zugriff verweigert' }) });
    assert.match(fail, /fehlgeschlagen/);
  });

  it('registerNzbHandler Linux schreibt nur ins übergebene Home', async () => {
    const home = await tmp();
    const calls: string[] = [];
    const msg = await registerNzbHandler(launcher, {
      platform: 'linux', home, run: async (c, a) => { calls.push([c, ...a].join(' ')); return { code: 0, output: '' }; },
    });
    assert.match(msg, /geöffnet/);
    assert.match(await readFile(join(home, '.local', 'share', 'applications', 'neobinz.desktop'), 'utf8'), /MimeType=application\/x-nzb;/);
    assert.match(await readFile(join(home, '.local', 'share', 'mime', 'packages', 'neobinz-nzb.xml'), 'utf8'), /x-nzb/);
    assert.ok(calls.some((c) => c.startsWith('update-mime-database ')));
    assert.ok(calls.includes('xdg-mime default neobinz.desktop application/x-nzb'));
  });

  it('fehlende Linux-Tools liefern eine klare Meldung statt eines Absturzes', async () => {
    const home = await tmp();
    const msg = await registerNzbHandler(launcher, { platform: 'linux', home, run: async () => ({ code: null, output: 'ENOENT' }) });
    assert.match(msg, /xdg-mime|xdg-utils/);
    const other = await registerNzbHandler(launcher, { platform: 'freebsd' });
    assert.match(other, /nicht unterstützt/);
  });
});

describe('mitgelieferter NZB-Monkey', () => {
  it('legt config.txt aus der Vorlage an und richtet SABnzbd-Ziel auf NeoBinz ein', async () => {
    const { ensureBundledNzbMonkey } = await import('../src/integration.ts');
    const root = await mkdtemp(join(os.tmpdir(), 'nb-monkey-'));
    const exe = process.platform === 'win32' ? 'nzb-monkey-go.exe' : 'nzb-monkey-go';
    const opts = { host: '127.0.0.1', port: 6790, apiKey: 'abc123' };
    try {
      assert.equal(await ensureBundledNzbMonkey(root, opts), 'missing');
      await mkdir(join(root, 'nzbmonkey'));
      await writeFile(join(root, 'nzbmonkey', exe), '');
      const template = await readFile(new URL('../build/windows/nzbmonkey/config.default.txt', import.meta.url), 'utf8');
      await writeFile(join(root, 'nzbmonkey', 'config.default.txt'), template);
      assert.equal(await ensureBundledNzbMonkey(root, opts), 'updated');
      const cfg = await readFile(join(root, 'nzbmonkey', 'config.txt'), 'utf8');
      assert.match(cfg, /\[GENERAL\][\s\S]*?target = "SABNZBD"/);
      assert.match(cfg, /\[SABNZBD\][\s\S]*?port = 6790[\s\S]*?nzbkey = "abc123"/);
      assert.match(cfg, /\[DIRECTSEARCH\]/, 'übrige Abschnitte der Vorlage bleiben erhalten');
      assert.equal((cfg.match(/^target\s*=/gm) || []).length, 1, 'kein doppelter Schlüssel');
      // zweiter Lauf ändert nichts; Portwechsel wird übernommen
      assert.equal(await ensureBundledNzbMonkey(root, opts), 'same');
      assert.equal(await ensureBundledNzbMonkey(root, { ...opts, port: 7000 }), 'updated');
      assert.match(await readFile(join(root, 'nzbmonkey', 'config.txt'), 'utf8'), /port = 7000/);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
