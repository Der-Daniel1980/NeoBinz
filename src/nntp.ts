import net from 'node:net';
import tls from 'node:tls';

export class ArticleNotFoundError extends Error {
  code: number;
  messageId: string;
  constructor(messageId: string, code = 430) {
    super(`Artikel nicht gefunden: <${messageId}>`);
    this.name = 'ArticleNotFoundError';
    this.code = code;
    this.messageId = messageId;
  }
}

export class NntpError extends Error {
  code: number;
  /** Server lehnt nur wegen zu vieler gleichzeitiger Verbindungen ab (kein Zugangsdatenfehler). */
  limit: boolean;
  /** Verbindung brach ab (Abbruch/Timeout), nachdem der Artikelrumpf schon begonnen hatte – Fehler des Artikels. */
  midBody = false;
  /** Server antwortete auf BODY mit einem Code, der weder 222 noch 430/423 ist – Fehler des Artikels. */
  article = false;
  /** Message-ID ungültig (Leerzeichen bzw. `<>`) – wie 430 behandeln, ohne den Server zu fragen. */
  badId = false;
  /** Verbindung brach nach dem BODY-Befehl ab, bevor die Statuszeile kam. */
  beforeStatus = false;
  /** Server lehnte BODY insgesamt ab (400/403/481/482/502) – Fehler des Servers, nicht des Artikels. */
  rejected = false;
  constructor(code: number, message: string, limit = false) {
    super(message);
    this.name = 'NntpError';
    this.code = code;
    this.limit = limit;
  }
}

/** Erkennt Ablehnungen wegen Verbindungslimit (viele Anbieter nutzen dafür ebenfalls 481/482/502). */
/** Kontingent- bzw. Kontomeldung des Anbieters (nie ein Verbindungslimit). */
export function isQuotaText(text: string): boolean {
  return /quota|expired|download limit|traffic|volume|credit|block account/i.test(text);
}

/** Ablehnung des Zugangs wegen Kontingent/Konto – wie eine BODY-Ablehnung behandeln (andere Server übernehmen). */
function quotaRejection(code: number, text: string): NntpError {
  const e = new NntpError(code, `Server lehnt den Zugang ab (${code} ${text})`);
  e.rejected = true;
  return e;
}

export function isConnectionLimit(code: number, text: string): boolean {
  // Kontingent- und Kontomeldungen („quota exceeded“, „download limit reached“, „account expired“) sind kein Verbindungslimit
  if (isQuotaText(text)) return false;
  if (code === 400) return true;
  return /connection|too many|limit|maximum|exceed|session|in use|already logged/i.test(text);
}

/**
 * BODY-Antworten, mit denen der Server den Zugang insgesamt ablehnt (nicht den einzelnen Artikel):
 * 400 Dienst nicht verfügbar, 403 interner Fehler, 481/482 Anmeldung/Konto, 502 Zugriff verweigert
 * (z. B. Kontingent aufgebraucht).
 */
export function isServerRejection(code: number): boolean {
  return code === 400 || code === 403 || code === 481 || code === 482 || code === 502;
}

export interface NntpOptions {
  host: string;
  port: number;
  ssl: boolean;
  rejectUnauthorized: boolean;
  username: string;
  password: string;
  timeoutMs?: number;
}

interface Response {
  code: number;
  text: string;
  body: Buffer | null;
}

interface Waiter {
  multi: (code: number) => boolean;
  resolve: (r: Response) => void;
  reject: (e: Error) => void;
}

const NL_DOT = Buffer.from('\n.');
const DEFAULT_TIMEOUT = 60_000;

function describeSocketError(e: NodeJS.ErrnoException, host: string): NntpError {
  switch (e.code) {
    case 'ECONNREFUSED': return new NntpError(0, `Verbindung abgelehnt von ${host} (Port prüfen)`);
    case 'ENOTFOUND':
    case 'EAI_AGAIN': return new NntpError(0, `Server "${host}" nicht gefunden (Hostname/Internet prüfen)`);
    case 'ETIMEDOUT': return new NntpError(0, `Zeitüberschreitung bei der Verbindung zu ${host}`);
    case 'ECONNRESET': return new NntpError(0, 'Verbindung vom Server zurückgesetzt');
    case 'EPIPE': return new NntpError(0, 'Verbindung unterbrochen');
    case 'DEPTH_ZERO_SELF_SIGNED_CERT':
    case 'SELF_SIGNED_CERT_IN_CHAIN':
    case 'UNABLE_TO_VERIFY_LEAF_SIGNATURE':
    case 'CERT_HAS_EXPIRED':
    case 'ERR_TLS_CERT_ALTNAME_INVALID':
      return new NntpError(0, `TLS-Zertifikat von ${host} ungültig (${e.code}) – ggf. Zertifikatsprüfung abschalten`);
    default: return new NntpError(0, `Netzwerkfehler: ${e.message}`);
  }
}

export class NntpConnection {
  readonly opts: NntpOptions;
  onBytes: ((n: number) => void) | null = null;

  private _connected = false;
  private socket: net.Socket | null = null;
  private waiter: Waiter | null = null;
  private inbox: Buffer[] = [];
  private onOpenFail: ((e: Error) => void) | null = null;
  private queue: Promise<unknown> = Promise.resolve();

  // Empfangszustand
  private phase: 'status' | 'body' = 'status';
  private statusChunks: Buffer[] = [];
  private statusLen = 0;
  private bodyChunks: Buffer[] = [];
  private lineStart = true;
  private carry: Buffer | null = null;
  private pendingCode = 0;
  private pendingText = '';
  private bodySent = false; // BODY ist abgeschickt, Statuszeile steht noch aus

  constructor(opts: NntpOptions) {
    this.opts = opts;
  }

  get connected(): boolean {
    return this._connected;
  }

  private get timeoutMs(): number {
    return this.opts.timeoutMs ?? DEFAULT_TIMEOUT;
  }

  async connect(): Promise<void> {
    if (this._connected) return;
    await this.openSocket();
    try {
      const greet = await this.expect(() => false);
      if (greet.code !== 200 && greet.code !== 201) {
        // Ablehnung schon bei der Begrüßung hat nie mit dem Passwort zu tun – meist Verbindungslimit/Überlast
        if (isQuotaText(greet.text)) throw quotaRejection(greet.code, greet.text);
        throw new NntpError(greet.code, `Server hat die Verbindung nicht akzeptiert (${greet.code} ${greet.text})`, greet.code === 400 || greet.code === 502);
      }
      if (this.opts.username) await this.authenticate();
      this._connected = true;
    } catch (e) {
      this.close();
      throw e;
    }
  }

  private openSocket(): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const { host, port, ssl, rejectUnauthorized } = this.opts;
      let settled = false;
      const done = (err?: Error) => {
        if (settled) return;
        settled = true;
        this.onOpenFail = null;
        if (err) reject(err); else resolve();
      };
      this.onOpenFail = done;
      let sock: net.Socket;
      try {
        if (ssl) {
          const o: tls.ConnectionOptions = { host, port, rejectUnauthorized };
          if (net.isIP(host) === 0) o.servername = host;
          sock = tls.connect(o, () => done());
        } else {
          sock = net.connect({ host, port }, () => done());
        }
      } catch (e) {
        done(new NntpError(0, `Verbindung nicht möglich: ${(e as Error).message}`));
        return;
      }
      this.socket = sock;
      sock.setNoDelay(true);
      sock.setTimeout(this.timeoutMs);
      sock.on('data', (chunk: Buffer) => this.onData(chunk));
      sock.on('error', (e: NodeJS.ErrnoException) => this.fail(describeSocketError(e, host), sock));
      sock.on('close', () => this.fail(new NntpError(0, 'Verbindung vom Server getrennt'), sock));
      sock.on('timeout', () => this.fail(new NntpError(0, `Zeitüberschreitung (${Math.round(this.timeoutMs / 1000)} s ohne Antwort von ${host})`), sock));
    });
  }

  private fail(err: Error, sock?: net.Socket): void {
    if (sock && sock !== this.socket) return; // Ereignis einer alten Verbindung
    this._connected = false;
    const s = this.socket;
    const w = this.waiter;
    const of = this.onOpenFail;
    if (w && this.phase === 'body' && err instanceof NntpError) err.midBody = true;
    else if (w && this.bodySent && err instanceof NntpError) err.beforeStatus = true;
    this.bodySent = false;
    this.waiter = null;
    this.resetReceive();
    if (s && !s.destroyed) s.destroy();
    if (of) of(err);
    if (w) w.reject(err);
  }

  private resetReceive(): void {
    this.phase = 'status';
    this.statusChunks = [];
    this.statusLen = 0;
    this.bodyChunks = [];
    this.carry = null;
    this.lineStart = true;
  }

  private onData(chunk: Buffer): void {
    if (this.onBytes) this.onBytes(chunk.length);
    if (!this.waiter) {
      this.inbox.push(chunk);
      return;
    }
    try {
      this.feed(chunk);
    } catch (e) {
      this.fail(e instanceof Error ? e : new NntpError(0, String(e)));
    }
  }

  private expect(multi: (code: number) => boolean): Promise<Response> {
    return new Promise<Response>((resolve, reject) => {
      if (!this.socket || this.socket.destroyed) {
        reject(new NntpError(0, 'Keine Verbindung zum Server'));
        return;
      }
      this.waiter = { multi, resolve, reject };
      this.socket.setTimeout(this.timeoutMs);
      try {
        while (this.inbox.length && this.waiter) this.feed(this.inbox.shift()!);
      } catch (e) {
        this.fail(e instanceof Error ? e : new NntpError(0, String(e)));
      }
    });
  }

  private send(line: string, multi: (code: number) => boolean = () => false): Promise<Response> {
    const p = this.expect(multi);
    if (this.waiter && this.socket && !this.socket.destroyed) {
      this.socket.write(line + '\r\n', (err) => {
        if (err) this.fail(describeSocketError(err as NodeJS.ErrnoException, this.opts.host), this.socket ?? undefined);
      });
    }
    return p;
  }

  private finish(r: Response): void {
    const w = this.waiter;
    this.waiter = null;
    this.phase = 'status';
    this.bodyChunks = [];
    this.carry = null;
    if (this.socket && !this.socket.destroyed) this.socket.setTimeout(0);
    if (w) w.resolve(r);
  }

  private feed(chunk: Buffer): void {
    if (this.phase === 'body') {
      this.feedBody(chunk);
      return;
    }
    const nl = chunk.indexOf(10);
    if (nl < 0) {
      this.statusChunks.push(chunk);
      this.statusLen += chunk.length;
      if (this.statusLen > 65536) throw new NntpError(0, 'Ungültige Serverantwort (Statuszeile zu lang)');
      return;
    }
    this.statusChunks.push(chunk.subarray(0, nl));
    const line = Buffer.concat(this.statusChunks).toString('utf8').replace(/\r$/, '');
    this.statusChunks = [];
    this.statusLen = 0;
    const code = parseInt(line.slice(0, 3), 10);
    if (!Number.isFinite(code) || !/^\d{3}(\s|$)/.test(line)) {
      throw new NntpError(0, `Ungültige Serverantwort: ${line.slice(0, 80)}`);
    }
    const text = line.slice(4);
    const rest = chunk.subarray(nl + 1);
    const w = this.waiter!;
    if (w.multi(code)) {
      this.phase = 'body';
      this.pendingCode = code;
      this.pendingText = text;
      this.lineStart = true;
      this.carry = null;
      this.bodyChunks = [];
      if (rest.length) this.feedBody(rest);
    } else {
      this.finish({ code, text, body: null });
      if (rest.length) this.inbox.unshift(rest);
    }
  }

  /** Mehrzeilige Antwort: Dot-Unstuffing und Terminatorsuche in einem Durchlauf. */
  private feedBody(input: Buffer): void {
    let chunk = input;
    if (this.carry) {
      chunk = Buffer.concat([this.carry, input]);
      this.carry = null;
      this.lineStart = true;
    }
    const len = chunk.length;
    if (len === 0) return;
    let segStart = 0;
    let search = 0;
    let endAt = len;
    let first = this.lineStart && chunk[0] === 0x2e;
    let carried = false;

    for (;;) {
      let p: number;
      if (first) {
        p = 0;
        first = false;
      } else {
        const idx = chunk.indexOf(NL_DOT, search);
        if (idx < 0) break;
        p = idx + 1;
      }
      // p = Position eines Punktes am Zeilenanfang
      if (p + 1 >= len) { // Lookahead fehlt → Rest für das nächste Paket zurückhalten
        this.carry = Buffer.from(chunk.subarray(p));
        endAt = p;
        carried = true;
        break;
      }
      const n = chunk[p + 1]!;
      if (n === 0x2e) { // ".." → "."
        if (p > segStart) this.bodyChunks.push(chunk.subarray(segStart, p));
        segStart = p + 1;
        search = p + 2;
        continue;
      }
      if (n === 0x0d || n === 0x0a) {
        let after: number;
        if (n === 0x0d) {
          if (p + 2 >= len) {
            this.carry = Buffer.from(chunk.subarray(p));
            endAt = p;
            carried = true;
            break;
          }
          after = chunk[p + 2] === 0x0a ? p + 3 : -1;
        } else {
          after = p + 2; // tolerant: ".\n"
        }
        if (after > 0) { // Terminator
          if (p > segStart) this.bodyChunks.push(chunk.subarray(segStart, p));
          const body = this.bodyChunks.length === 1 ? Buffer.from(this.bodyChunks[0]!) : Buffer.concat(this.bodyChunks);
          const rest = after < len ? chunk.subarray(after) : null;
          this.finish({ code: this.pendingCode, text: this.pendingText, body });
          if (rest) this.inbox.unshift(rest);
          return;
        }
      }
      search = p + 1;
    }

    if (endAt > segStart) this.bodyChunks.push(chunk.subarray(segStart, endAt));
    this.lineStart = carried ? true : chunk[len - 1] === 0x0a;
  }

  private async authenticate(): Promise<void> {
    const { username, password } = this.opts;
    let r = await this.send(`AUTHINFO USER ${username}`);
    if (r.code === 381) r = await this.send(`AUTHINFO PASS ${password}`);
    if (r.code === 281 || r.code === 250) return;
    if ((r.code === 481 || r.code === 482 || r.code === 502) && isQuotaText(r.text)) throw quotaRejection(r.code, r.text);
    if ((r.code === 481 || r.code === 482 || r.code === 502) && isConnectionLimit(r.code, r.text)) {
      throw new NntpError(r.code, `Zu viele gleichzeitige Verbindungen (${r.code} ${r.text})`, true);
    }
    if (r.code === 481 || r.code === 482 || r.code === 502 || r.code === 381) {
      throw new NntpError(r.code, `Anmeldung fehlgeschlagen (${r.code}): Benutzername oder Passwort falsch${r.text ? ` – Server: ${r.text}` : ''}`);
    }
    throw new NntpError(r.code, `Anmeldung nicht möglich (${r.code} ${r.text})`);
  }

  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const p = this.queue.then(fn, fn);
    this.queue = p.catch(() => undefined);
    return p;
  }

  body(messageId: string): Promise<Buffer> {
    const id = messageId.replace(/^<|>$/g, '');
    if (/[\s<>]/.test(id) || id === '') {
      const e = new NntpError(0, `Ungültige Message-ID: ${messageId.slice(0, 80)}`);
      e.article = true;
      e.badId = true;
      return Promise.reject(e);
    }
    return this.enqueue(async () => {
      if (!this._connected) throw new NntpError(0, 'Nicht mit dem Server verbunden');
      const cmd = `BODY <${id}>`;
      const sendBody = async () => {
        this.bodySent = true;
        try { return await this.send(cmd, (c) => c === 222); } finally { this.bodySent = false; }
      };
      let r = await sendBody();
      if (r.code === 480) {
        if (!this.opts.username) throw new NntpError(480, 'Server verlangt eine Anmeldung, aber kein Benutzername ist konfiguriert');
        await this.authenticate();
        r = await sendBody();
      }
      if (r.code === 222 && r.body) return r.body;
      if (r.code === 430 || r.code === 423) throw new ArticleNotFoundError(id, r.code);
      if (isServerRejection(r.code)) {
        // Ablehnung des Servers, nicht des Artikels (Kontingent aufgebraucht, Konto abgelaufen, Dienst nicht
        // verfügbar): wie ein Verbindungsfehler behandeln – Server pausieren, Artikel nicht als fehlend zählen.
        // nach erfolgreicher Anmeldung nur eindeutige Verbindungshinweise als Limit werten:
        // „quota exceeded“, „download limit reached“ sind Kontingent-Meldungen, keine Verbindungslimits
        const limit = /too many connections|connection limit|connections? in use|already logged/i.test(r.text);
        const e = new NntpError(r.code, `Server lehnt den Abruf ab (${r.code} ${r.text})`, limit);
        e.rejected = true;
        throw e;
      }
      const e = new NntpError(r.code, `Unerwartete Serverantwort auf BODY (${r.code} ${r.text})`);
      e.article = true;
      throw e;
    });
  }

  async quit(): Promise<void> {
    try {
      await this.enqueue(async () => {
        if (this.socket && !this.socket.destroyed && this._connected) {
          await this.send('QUIT');
        }
      });
    } catch {
      // egal – Verbindung wird ohnehin geschlossen
    } finally {
      this.close();
    }
  }

  close(): void {
    this._connected = false;
    const s = this.socket;
    if (s && !s.destroyed) s.destroy();
    const w = this.waiter;
    this.waiter = null;
    this.resetReceive();
    if (w) w.reject(new NntpError(0, 'Verbindung geschlossen'));
  }
}

export async function testServer(opts: NntpOptions): Promise<{ ok: boolean; message: string; latencyMs: number }> {
  const conn = new NntpConnection({ ...opts, timeoutMs: opts.timeoutMs ?? 15_000 });
  const t0 = Date.now();
  try {
    await conn.connect();
    const latencyMs = Date.now() - t0;
    await conn.quit();
    return { ok: true, message: `Verbindung erfolgreich (${latencyMs} ms${opts.username ? ', Anmeldung OK' : ''})`, latencyMs };
  } catch (e) {
    conn.close();
    return { ok: false, message: e instanceof Error ? e.message : String(e), latencyMs: Date.now() - t0 };
  }
}
