// Schaltbarer TCP-Weiterleiter für die Black-Box-Tests der Rust-Ausgabe: lauscht auf einem festen Port
// und leitet an einen Mock-Server weiter. `down()` schließt den Port (Verbindungen werden abgelehnt,
// offene getrennt), `up()` öffnet ihn wieder – so lässt sich ein Netzausfall nachstellen.
import net from 'node:net';

export interface SwitchableProxy {
  port: number;
  up(): Promise<void>;
  down(): Promise<void>;
  close(): Promise<void>;
}

export async function startSwitchableProxy(target: () => number, port: number, initiallyUp = true): Promise<SwitchableProxy> {
  let server: net.Server | null = null;
  const sockets = new Set<net.Socket>();

  const up = () => new Promise<void>((resolve, reject) => {
    if (server) return resolve();
    const s = net.createServer((client) => {
      const upstream = net.connect(target(), '127.0.0.1');
      sockets.add(client);
      sockets.add(upstream);
      const done = () => { client.destroy(); upstream.destroy(); sockets.delete(client); sockets.delete(upstream); };
      client.on('error', done);
      upstream.on('error', done);
      client.on('close', done);
      upstream.on('close', done);
      client.pipe(upstream);
      upstream.pipe(client);
    });
    s.once('error', reject);
    s.listen(port, '127.0.0.1', () => { server = s; resolve(); });
  });

  const down = () => new Promise<void>((resolve) => {
    for (const x of sockets) x.destroy();
    sockets.clear();
    const s = server;
    server = null;
    if (!s) return resolve();
    s.close(() => resolve());
  });

  if (initiallyUp) await up();
  return { port, up, down, close: down };
}

/**
 * Weiterleiter, der die Verbindung trennt, sobald der Client `BODY <id>` für eine der angegebenen
 * Message-IDs schickt – also nach BODY, aber vor der Statuszeile. Zählt die Trennungen.
 */
export async function startDroppingProxy(target: number, port: number, dropIds: string[]): Promise<{ port: number; drops: () => number; close(): Promise<void> }> {
  const sockets = new Set<net.Socket>();
  let drops = 0;
  const ids = dropIds.map((x) => x.replace(/^<|>$/g, ''));
  const server = net.createServer((client) => {
    const upstream = net.connect(target, '127.0.0.1');
    sockets.add(client);
    sockets.add(upstream);
    const done = () => { client.destroy(); upstream.destroy(); sockets.delete(client); sockets.delete(upstream); };
    client.on('error', done);
    upstream.on('error', done);
    client.on('close', done);
    upstream.on('close', done);
    upstream.pipe(client);
    let buf = '';
    client.on('data', (d: Buffer) => {
      buf += d.toString('latin1');
      let i: number;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i + 1);
        buf = buf.slice(i + 1);
        const m = /^BODY\s+<?([^>\s]+)>?/i.exec(line);
        if (m && ids.includes(m[1])) { drops++; done(); return; }
        upstream.write(Buffer.from(line, 'latin1'));
      }
    });
  });
  await new Promise<void>((res, rej) => { server.once('error', rej); server.listen(port, '127.0.0.1', () => res()); });
  return {
    port,
    drops: () => drops,
    close: () => new Promise<void>((res) => { for (const x of sockets) x.destroy(); server.close(() => res()); }),
  };
}
