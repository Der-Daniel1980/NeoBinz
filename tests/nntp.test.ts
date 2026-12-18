import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { NntpConnection, ArticleNotFoundError, NntpError, testServer } from '../src/nntp.ts';
import type { NntpOptions } from '../src/nntp.ts';
import { decodeYenc } from '../src/yenc.ts';
import { startMockNntp } from './helpers/mock-nntp.ts';
import { makeTestRelease } from './helpers/make-nzb.ts';
import { parseNzb } from '../src/nzb.ts';

function opts(port: number, extra: Partial<NntpOptions> = {}): NntpOptions {
  return { host: '127.0.0.1', port, ssl: false, rejectUnauthorized: true, username: '', password: '', ...extra };
}

test('Verbindung ohne Auth, BODY liefert den Rumpf, Statistik wird gezählt', async () => {
  const payload = Buffer.from('line1\r\nline2\r\n');
  const mock = await startMockNntp({ articles: new Map([['a@x', payload]]) });
  const c = new NntpConnection(opts(mock.port));
  let bytes = 0;
  c.onBytes = (n) => { bytes += n; };
  try {
    await c.connect();
    assert.equal(c.connected, true);
    const body = await c.body('a@x');
    assert.ok(body.equals(payload), JSON.stringify(body.toString()));
    assert.ok(bytes > payload.length);
    // mit spitzen Klammern
    assert.ok((await c.body('<a@x>')).equals(payload));
    assert.equal(mock.stats.bodyRequests, 2);
    await c.quit();
    assert.equal(c.connected, false);
  } finally {
    c.close();
    await mock.close();
  }
});

test('Authentifizierung erfolgreich', async () => {
  const mock = await startMockNntp({ articles: new Map([['a@x', Buffer.from('ok\r\n')]]), username: 'u', password: 'p' });
  const c = new NntpConnection(opts(mock.port, { username: 'u', password: 'p' }));
  try {
    await c.connect();
    assert.ok((await c.body('a@x')).equals(Buffer.from('ok\r\n')));
  } finally {
    c.close();
    await mock.close();
  }
});

test('Authentifizierung fehlgeschlagen → NntpError (deutsch), nicht verbunden', async () => {
  const mock = await startMockNntp({ articles: new Map(), username: 'u', password: 'p' });
  const c = new NntpConnection(opts(mock.port, { username: 'u', password: 'falsch' }));
  try {
    await assert.rejects(c.connect(), (e: unknown) => {
      assert.ok(e instanceof NntpError);
      assert.equal(e.code, 481);
      assert.match(e.message, /Anmeldung fehlgeschlagen/);
      return true;
    });
    assert.equal(c.connected, false);
  } finally {
    c.close();
    await mock.close();
  }
});

test('430 → ArticleNotFoundError, Verbindung bleibt benutzbar', async () => {
  const mock = await startMockNntp({ articles: new Map([['da@x', Buffer.from('da\r\n')]]) });
  const c = new NntpConnection(opts(mock.port));
  try {
    await c.connect();
    await assert.rejects(c.body('fehlt@x'), ArticleNotFoundError);
    assert.equal(c.connected, true);
    assert.ok((await c.body('da@x')).equals(Buffer.from('da\r\n')));
  } finally {
    c.close();
    await mock.close();
  }
});

test('Dot-Stuffing: Zeilen mit führenden Punkten kommen unverändert an', async () => {
  const raw = Buffer.from('.hidden\r\n..two\r\n.\r\n...\r\nnormal\r\n.last\r\n');
  const mock = await startMockNntp({ articles: new Map([['d@x', raw]]) });
  const c = new NntpConnection(opts(mock.port));
  try {
    await c.connect();
    assert.ok((await c.body('d@x')).equals(raw), 'Punktzeilen');
  } finally {
    c.close();
    await mock.close();
  }
});

test('Terminator und Punktzeilen über TCP-Chunkgrenzen (1-Byte-Pakete)', async () => {
  const raw = Buffer.from('.a\r\n..b\r\n.\r\nende\r\n.\r\n');
  const mock = await startMockNntp({ articles: new Map([['s@x', raw], ['t@x', Buffer.from('x\r\n')]]), chunkSize: 1 });
  const c = new NntpConnection(opts(mock.port));
  try {
    await c.connect();
    assert.ok((await c.body('s@x')).equals(raw));
    // Folgekommando funktioniert → Terminator sauber verbraucht
    assert.ok((await c.body('t@x')).equals(Buffer.from('x\r\n')));
  } finally {
    c.close();
    await mock.close();
  }
});

test('Chunk-Größen 2..7 liefern identische Ergebnisse', async () => {
  const raw = Buffer.from('.\r\n..\r\n.x\r\n\r\n.\r\nabc\r\n');
  for (const chunkSize of [2, 3, 4, 5, 7]) {
    const mock = await startMockNntp({ articles: new Map([['s@x', raw]]), chunkSize });
    const c = new NntpConnection(opts(mock.port));
    try {
      await c.connect();
      assert.ok((await c.body('s@x')).equals(raw), `chunkSize ${chunkSize}`);
    } finally {
      c.close();
      await mock.close();
    }
  }
});

test('Timeout → Fehler und connected=false', async () => {
  const mock = await startMockNntp({ articles: new Map([['a@x', Buffer.from('x\r\n')]]), hangOnBody: true });
  const c = new NntpConnection(opts(mock.port, { timeoutMs: 250 }));
  try {
    await c.connect();
    const t0 = Date.now();
    await assert.rejects(c.body('a@x'), (e: unknown) => {
      assert.ok(e instanceof NntpError);
      assert.match(e.message, /Zeitüberschreitung/);
      return true;
    });
    assert.ok(Date.now() - t0 < 3000);
    assert.equal(c.connected, false);
    await assert.rejects(c.body('a@x'), NntpError);
  } finally {
    c.close();
    await mock.close();
  }
});

test('Verbindungsabbruch mitten im Download → Fehler, connected=false', async () => {
  const big = randomBytes(5000).toString('hex'); // 10000 Zeichen, eine Zeile
  const mock = await startMockNntp({ articles: new Map([['a@x', Buffer.from(big + '\r\n')]]), dropAfterBytes: 3000 });
  const c = new NntpConnection(opts(mock.port));
  try {
    await c.connect();
    await assert.rejects(c.body('a@x'), NntpError);
    assert.equal(c.connected, false);
  } finally {
    c.close();
    await mock.close();
  }
});

test('Kommandos werden serialisiert (parallele body()-Aufrufe)', async () => {
  const articles = new Map<string, Buffer>();
  for (let i = 0; i < 20; i++) articles.set(`m${i}@x`, Buffer.from(`inhalt ${i}\r\n`));
  const mock = await startMockNntp({ articles, latencyMs: 2 });
  const c = new NntpConnection(opts(mock.port));
  try {
    await c.connect();
    const res = await Promise.all([...articles.keys()].map((k) => c.body(k)));
    res.forEach((b, i) => assert.equal(b.toString(), `inhalt ${i}\r\n`));
  } finally {
    c.close();
    await mock.close();
  }
});

test('Ungültige Message-ID (CRLF-Injection) wird abgelehnt', async () => {
  const mock = await startMockNntp({ articles: new Map() });
  const c = new NntpConnection(opts(mock.port));
  try {
    await c.connect();
    await assert.rejects(c.body('a@x>\r\nQUIT'), /Ungültige Message-ID/);
    assert.equal(c.connected, true);
  } finally {
    c.close();
    await mock.close();
  }
});

test('Ende-zu-Ende: yEnc-Release über Mock-Server herunterladen und dekodieren', async () => {
  const files = [
    { name: 'a.bin', data: randomBytes(250_000) },
    { name: 'b.txt', data: Buffer.from('.punkt am anfang\r\n'.repeat(500)) },
  ];
  const { nzbXml, articles } = makeTestRelease(files, { segmentSize: 70_000 });
  const doc = parseNzb(nzbXml);
  assert.equal(doc.files.length, 2);
  const mock = await startMockNntp({ articles });
  const c = new NntpConnection(opts(mock.port));
  try {
    await c.connect();
    for (let fi = 0; fi < doc.files.length; fi++) {
      const parts: Buffer[] = [];
      for (const seg of doc.files[fi]!.segments) {
        const part = decodeYenc(await c.body(seg.messageId));
        assert.equal(part.crcOk, true);
        assert.equal(part.name, files[fi]!.name);
        parts.push(part.data);
      }
      assert.ok(Buffer.concat(parts).equals(files[fi]!.data), files[fi]!.name);
    }
  } finally {
    c.close();
    await mock.close();
  }
});

test('Obfuskierte Releases: Subject und yEnc-Name sind Hex', () => {
  const { nzbXml } = makeTestRelease([{ name: 'geheim.bin', data: randomBytes(1000) }], { obfuscate: true });
  const doc = parseNzb(nzbXml);
  assert.match(doc.files[0]!.subject, /^[0-9a-f]{24}$/);
  assert.ok(!nzbXml.includes('geheim.bin'));
});

test('testServer: Erfolg, falsches Passwort, nicht erreichbarer Port – wirft nie', async () => {
  const mock = await startMockNntp({ articles: new Map(), username: 'u', password: 'p' });
  try {
    const ok = await testServer(opts(mock.port, { username: 'u', password: 'p' }));
    assert.equal(ok.ok, true);
    assert.ok(ok.latencyMs >= 0);
    assert.match(ok.message, /erfolgreich/);

    const bad = await testServer(opts(mock.port, { username: 'u', password: 'x' }));
    assert.equal(bad.ok, false);
    assert.match(bad.message, /Anmeldung fehlgeschlagen/);
  } finally {
    await mock.close();
  }
  // Port nach dem Schließen: Verbindung abgelehnt
  const refused = await testServer(opts(mock.port, { timeoutMs: 2000 }));
  assert.equal(refused.ok, false);
  assert.ok(refused.message.length > 0);
  const nohost = await testServer(opts(1, { host: 'gibt-es-nicht.invalid', timeoutMs: 3000 }));
  assert.equal(nohost.ok, false);
});
