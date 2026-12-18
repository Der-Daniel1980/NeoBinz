import net from 'node:net';

export interface MockNntpOptions {
  /** messageId (ohne <>) -> roher Artikelrumpf (bereits yEnc-kodiert, NICHT dot-gestuffed) */
  articles: Map<string, Buffer>;
  username?: string;
  password?: string;
  tls?: false;
  latencyMs?: number;
  dropAfterBytes?: number;
  /** Optional: Antworten in Stücken dieser Größe schreiben (Terminator über Chunkgrenzen testen). */
  chunkSize?: number;
  /** Optional: auf BODY nie antworten (Timeout-Test). */
  hangOnBody?: boolean;
  /** Optional: höchstens so viele angemeldete Verbindungen; weitere bekommen limitText (Standard: 502 ohne Hinweis). */
  maxConnections?: number;
  limitText?: string;
}

export interface MockNntp {
  port: number;
  close(): Promise<void>;
  stats: { bodyRequests: number; connections: number; authAttempts: number; limitRejects: number };
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Dot-Stuffing: Zeilen, die mit '.' beginnen, bekommen einen zusätzlichen Punkt. Stellt abschließendes CRLF sicher. */
export function dotStuff(raw: Buffer): Buffer {
  const parts: Buffer[] = [];
  let start = 0;
  let atLineStart = true;
  for (let i = 0; i < raw.length; i++) {
    if (atLineStart && raw[i] === 0x2e) {
      parts.push(raw.subarray(start, i), Buffer.from('.'));
      start = i;
    }
    atLineStart = raw[i] === 0x0a;
  }
  parts.push(raw.subarray(start));
  let out = Buffer.concat(parts);
  if (out.length > 0 && !(out[out.length - 1] === 0x0a)) out = Buffer.concat([out, Buffer.from('\r\n')]);
  return out;
}

export async function startMockNntp(opts: MockNntpOptions): Promise<MockNntp> {
  const stats = { bodyRequests: 0, connections: 0, authAttempts: 0, limitRejects: 0 };
  let authedCount = 0;
  const sockets = new Set<net.Socket>();
  const needAuth = opts.username !== undefined;

  const server = net.createServer((sock) => {
    sockets.add(sock);
    stats.connections++;
    sock.setNoDelay(true);
    sock.on('close', () => { sockets.delete(sock); if (authed && needAuth) authedCount--; });
    sock.on('error', () => {});

    let sent = 0;
    let dropped = false;
    let authed = !needAuth;
    let pendingUser: string | null = null;
    let buf = '';
    let chain: Promise<void> = Promise.resolve();

    const write = async (data: Buffer | string): Promise<void> => {
      if (dropped || sock.destroyed) return;
      let b = typeof data === 'string' ? Buffer.from(data, 'latin1') : data;
      if (opts.dropAfterBytes !== undefined && sent + b.length > opts.dropAfterBytes) {
        b = b.subarray(0, Math.max(0, opts.dropAfterBytes - sent));
        dropped = true;
      }
      const step = opts.chunkSize && opts.chunkSize > 0 ? opts.chunkSize : b.length || 1;
      for (let i = 0; i < b.length; i += step) {
        if (sock.destroyed) return;
        sock.write(b.subarray(i, i + step));
        if (opts.chunkSize) await sleep(1);
      }
      sent += b.length;
      if (dropped) sock.destroy();
    };

    const handle = async (line: string): Promise<void> => {
      const upper = line.toUpperCase();
      if (upper.startsWith('AUTHINFO USER ')) {
        pendingUser = line.slice(14);
        if (!needAuth) { authed = true; await write('281 Authentication accepted\r\n'); return; }
        await write('381 Password required\r\n');
      } else if (upper.startsWith('AUTHINFO PASS ')) {
        stats.authAttempts++;
        if (opts.maxConnections !== undefined && authedCount >= opts.maxConnections) {
          stats.limitRejects++;
          await write(`${opts.limitText ?? '502 Access denied'}\r\n`);
          sock.destroy();
          return;
        }
        if (pendingUser === opts.username && line.slice(14) === opts.password) {
          authed = true;
          authedCount++;
          await write('281 Authentication accepted\r\n');
        } else {
          await write('481 Authentication failed\r\n');
        }
      } else if (upper.startsWith('BODY ')) {
        if (!authed) { await write('480 Authentication required\r\n'); return; }
        stats.bodyRequests++;
        if (opts.hangOnBody) return;
        if (opts.latencyMs) await sleep(opts.latencyMs);
        const id = line.slice(5).trim().replace(/^<|>$/g, '');
        const art = opts.articles.get(id);
        if (!art) { await write('430 No such article\r\n'); return; }
        await write(`222 0 <${id}> body follows\r\n`);
        await write(dotStuff(art));
        await write('.\r\n');
      } else if (upper === 'QUIT') {
        await write('205 Bye\r\n');
        sock.end();
      } else {
        await write('500 Unknown command\r\n');
      }
    };

    sock.on('data', (d: Buffer) => {
      buf += d.toString('latin1');
      let nl: number;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).replace(/\r$/, '');
        buf = buf.slice(nl + 1);
        chain = chain.then(() => handle(line)).catch(() => {});
      }
    });

    void write('200 mock NNTP ready\r\n');
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const port = (server.address() as net.AddressInfo).port;

  return {
    port,
    stats,
    close: () =>
      new Promise<void>((resolve) => {
        for (const s of sockets) s.destroy();
        server.close(() => resolve());
      }),
  };
}
