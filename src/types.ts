// Gemeinsame Typen für alle Module. Nur "erasable" TypeScript (keine enums,
// keine namespaces, keine Parameter-Properties), damit Node die Typen direkt
// entfernen kann (node src/main.ts ohne Build-Schritt).

// ---------- NZB ----------
export interface NzbSegment {
  number: number;      // 1-basiert
  bytes: number;       // laut NZB (kodierte Größe)
  messageId: string;   // OHNE spitze Klammern
}

export interface NzbFile {
  subject: string;
  poster: string;
  date: number;        // Unix-Sekunden
  groups: string[];
  segments: NzbSegment[]; // nach number sortiert, Duplikate entfernt
}

export interface NzbDocument {
  meta: Record<string, string[]>; // z.B. title, password, category, tag
  files: NzbFile[];
}

// ---------- yEnc ----------
export interface YencPart {
  name: string;          // Dateiname aus =ybegin
  fileSize: number;      // Gesamtgröße der Datei (=ybegin size)
  part: number | null;   // =ybegin part
  total: number | null;  // =ybegin total
  begin: number;         // 1-basiert, aus =ypart (bei Single-Part: 1)
  end: number;           // inklusiv, aus =ypart (bei Single-Part: fileSize)
  data: Buffer;          // dekodierte Bytes
  crcOk: boolean | null; // null = keine CRC im =yend
}

// ---------- Konfiguration ----------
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
  host: string;      // Standard 127.0.0.1
  port: number;      // Standard 6790
  apiKey: string;    // für SABnzbd-kompatible API (NZB-Monkey)
  openWindow: boolean; // beim Start App-Fenster öffnen
}

export interface IndexerConfig {
  id: string;
  name: string;
  type: 'treasuremaps' | 'newznab';
  url: string;           // z. B. https://treasure-maps.com
  apiKey: string;
  enabled: boolean;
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
  ui: UiConfig;
}

// ---------- Post-Processing ----------
export interface PostJob {
  id: string;
  name: string;          // Jobname (Ordnername)
  dir: string;           // Ordner mit den heruntergeladenen Dateien
  targetDir: string;     // Zielordner für entpackte Dateien
  password: string | null;
  /** Dateien, deren vollständige MD5 schon gegen den par2-Index geprüft wurde (übernommene Dateien) */
  verifiedFiles?: string[];
  /**
   * Dateien konnten nicht fertiggestellt werden (z. B. vom Virenscanner gesperrt): Download-Ordner
   * samt par2-Dateien und Archiven bleibt erhalten, auch bei „alles aufräumen“.
   */
  unfinishedFiles?: boolean;
  /** Es fehlen Artikel bzw. es gab CRC-Fehler: Quellen bleiben erhalten, wenn par2 das Ergebnis nicht bestätigt. */
  missingArticles?: boolean;
}

export type PostStage = 'deobfuscate' | 'verify' | 'repair' | 'extract' | 'cleanup' | 'script';

export interface PostResult {
  ok: boolean;
  message: string;       // kurze, für Menschen lesbare Zusammenfassung (deutsch)
  finalDir: string;
  renamed: Array<{ from: string; to: string }>;
  repaired: boolean;
  /** par2 meldete „alles korrekt“, eine Reparatur war erfolgreich oder alle Dateien sind per MD5 bestätigt. */
  par2Verified: boolean;
  extracted: string[];   // Archive, die entpackt wurden
}

export interface FoundTools {
  par2: string | null;
  sevenZip: string | null;
  unrar: string | null;
}

// ---------- Ansicht für UI / API ----------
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
