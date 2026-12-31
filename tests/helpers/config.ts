import { randomBytes } from 'node:crypto';

/** Vollständige config.json, wie NeoBinz sie schreibt; Ordner und Port setzt der Test. */
export function defaultConfig(): any {
  return {
    servers: [], indexers: [], downloadDir: '', completeDir: '', watchDir: '', speedLimitBps: 0, minFreeSpaceMB: 1024,
    post: { par2: true, extract: true, deleteArchives: true, deletePar2: true, cleanupAll: false, stripRootFolder: false, script: '' },
    tools: { par2: '', sevenZip: '', unrar: '' },
    nzblnk: { nzbindex: true, nzbking: true, binsearch: true, direct: true },
    ui: { language: 'de', theme: 'auto', host: '127.0.0.1', port: 6790, apiKey: randomBytes(16).toString('hex'), openWindow: true, autoUpdate: false },
  };
}

/** Server-Eintrag mit Vorgaben für einen lokalen Mock-Server. */
export function serverConfig(s: { port: number } & Record<string, unknown>): any {
  return {
    id: randomBytes(6).toString('hex'), name: 'Server', host: '127.0.0.1', ssl: false, rejectUnauthorized: true,
    username: 'u', password: 'p', connections: 4, priority: 0, enabled: true, ...s,
  };
}
