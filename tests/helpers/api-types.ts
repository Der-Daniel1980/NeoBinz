// Datenformen der HTTP-API (wie rust/app/src/views.rs und rust/crates/nb-core/src/types.rs), für den UI-Mock.

export interface ServerConfig {
  id: string;
  name: string;
  host: string;
  port: number;          // 563 für SSL, 119 sonst
  ssl: boolean;
  rejectUnauthorized: boolean; // TLS-Zertifikat prüfen (Standard true)
  username: string;
  password: string;
  connections: number;
  priority: number;      // 0 = Hauptserver, >0 = Backup (wird nur bei fehlenden Artikeln genutzt)
  enabled: boolean;
}

export interface IndexerConfig {
  id: string;
  name: string;
  type: 'treasuremaps' | 'newznab';
  url: string;           // z. B. https://indexer.example
  apiKey: string;
  enabled: boolean;
}

export interface PostConfig {
  par2: boolean;            // prüfen/reparieren
  extract: boolean;         // entpacken
  deleteArchives: boolean;  // Archive nach erfolgreichem Entpacken löschen
  deletePar2: boolean;      // par2 nach Erfolg löschen
  cleanupAll?: boolean;     // nach Erfolg alle Reste im Download-Ordner löschen (auch frühere Versuche)
  stripRootFolder: boolean; // gemeinsamen Wurzelordner entfernen
  script: string;           // optionaler Befehl nach Abschluss; {dir} {name} {status}
}

export interface ToolPaths {
  par2: string;      // leer = automatisch suchen
  sevenZip: string;
  unrar: string;
}

export interface UiConfig {
  language: 'de' | 'en';
  theme: 'auto' | 'light' | 'dark'; // auto = wie das System
  host: string;      // Standard 127.0.0.1
  port: number;      // Standard 6790
  apiKey: string;    // für SABnzbd-kompatible API (andere Programme)
  openWindow: boolean; // beim Start App-Fenster öffnen
  autoUpdate: boolean; // neue Versionen selbst laden und einspielen
}

export interface Config {
  servers: ServerConfig[];
  indexers: IndexerConfig[];
  downloadDir: string;   // temporäre Daten
  completeDir: string;   // fertige Downloads
  watchDir: string;      // leer = aus; NZBs hier werden automatisch importiert
  speedLimitBps: number; // 0 = unbegrenzt
  minFreeSpaceMB: number;
  post: PostConfig;
  tools: ToolPaths;
  nzblnk: { nzbindex: boolean; nzbking: boolean; binsearch: boolean; direct: boolean }; // Quellen für NZB-Links
  ui: UiConfig;
}

export type JobStatus =
  | 'queued' | 'downloading' | 'paused'
  | 'verifying' | 'repairing' | 'extracting' | 'postprocessing'
  | 'done' | 'failed';

export interface FileView {
  name: string;
  totalBytes: number;
  doneBytes: number;
  segmentsTotal: number;
  segmentsDone: number;
  segmentsFailed: number;
  isPar2: boolean;
}

export interface JobView {
  id: string;
  name: string;
  status: JobStatus;
  totalBytes: number;
  doneBytes: number;
  failedBytes: number;
  progress: number;        // 0..1
  speedBps: number;
  etaSec: number | null;
  password: string | null;
  category: string | null;
  added: number;           // ms
  message: string | null;
  postProgress: number | null; // 0..100 während Prüfen/Reparieren/Entpacken
  postDetail: string | null;   // z. B. „Prüfe Datei 3 von 40“
  spaceNote: string | null;    // Hinweis: Speicher reicht (evtl.) nicht
  spaceBlocked: boolean;       // wartet auf freien Speicher
  files: FileView[];
}

export interface HistoryView {
  id: string;
  name: string;
  status: 'done' | 'failed';
  sizeBytes: number;
  completedAt: number;     // ms
  durationSec: number;
  path: string;
  message: string;
  log: string[];
}

export interface FoundTools {
  par2: string | null;
  sevenZip: string | null;
  unrar: string | null;
}

export interface StateView {
  version: string;
  paused: boolean;
  speedBps: number;
  speedLimitBps: number;
  queueBytesLeft: number;
  etaSec: number | null;
  diskFreeBytes: number | null;
  queue: JobView[];
  history: HistoryView[];
  servers: Array<{ id: string; name: string; enabled: boolean; activeConnections: number; errors: number; lastError: string | null }>;
  tools: FoundTools;
}

export interface LogEntry {
  time: number;
  level: 'info' | 'warn' | 'error';
  msg: string;
}
