// Speicherplatz-Vorabprüfung: Passt ein Download (inkl. Entpacken) noch auf die Platte?
// Reine Rechenlogik ohne Dateisystem – die Engine liefert die Zahlen, so ist alles testbar.

import { promises as fs } from 'node:fs';
import { dirname, parse } from 'node:path';

export interface SpaceJob {
  id: string;
  started: boolean;        // hat schon Daten geladen
  remaining: number;       // noch zu ladende Bytes
  total: number;           // Größe der Nutzdaten (ohne par2)
  archiveBytes: number;    // davon Archive, die entpackt werden
  ignore: boolean;         // Nutzer hat „Trotzdem laden“ gewählt
}

export interface SpaceInput {
  jobs: SpaceJob[];        // in Warteschlangen-Reihenfolge, ohne pausierte/fertige
  freeDownload: number;    // frei im Download-(Temp-)Ordner
  freeComplete: number;    // frei im Zielordner
  sameVolume: boolean;     // beide auf demselben Laufwerk
  reserve: number;         // Mindestreserve (Einstellung „Mindestens freier Speicher“)
  extract: boolean;
  deleteArchives: boolean;
}

export interface SpaceVerdict {
  id: string;
  block: boolean;          // nicht starten bzw. anhalten
  need: number;            // benötigt (Bytes, inkl. Reserve und Jobs davor)
  free: number;            // frei auf dem knappen Laufwerk
  where: 'download' | 'complete';
  extractOnly: boolean;    // Laden passt, nur das Entpacken wird knapp
}

/** Liefert für jeden Job, dessen Platz nicht reicht, ein Urteil (Jobs mit genug Platz fehlen). */
export function planSpace(inp: SpaceInput): SpaceVerdict[] {
  const out: SpaceVerdict[] = [];
  const ex = (j: SpaceJob) => (inp.extract ? j.archiveBytes : 0);
  let cumDl = 0;   // Wachstum durch Jobs davor (gleiches Laufwerk: bleibend; sonst: Temp-Daten)
  let cumC = 0;    // Zielordner (verschiedene Laufwerke)
  for (const j of inp.jobs) {
    if (inp.sameVolume) {
      const loadNeed = cumDl + j.remaining + inp.reserve;
      const peakNeed = loadNeed + ex(j); // beim Entpacken liegen Archiv und Inhalt gleichzeitig da
      if (peakNeed > inp.freeDownload) {
        const loadFits = loadNeed <= inp.freeDownload;
        const block = !j.ignore && (!j.started || !loadFits);
        out.push({ id: j.id, block, need: peakNeed, free: inp.freeDownload, where: 'download', extractOnly: loadFits });
        if (block) continue; // wartet – belegt keinen Platz, kleinere Jobs dahinter dürfen laden
      }
      cumDl += j.remaining + (inp.extract && !inp.deleteArchives ? j.archiveBytes : 0);
    } else {
      const dlNeed = cumDl + j.remaining + inp.reserve;
      const cNeed = cumC + j.total + inp.reserve;
      let block = false;
      if (dlNeed > inp.freeDownload) {
        block = !j.ignore;
        out.push({ id: j.id, block, need: dlNeed, free: inp.freeDownload, where: 'download', extractOnly: false });
      } else if (cNeed > inp.freeComplete) {
        block = !j.ignore && !j.started;
        out.push({ id: j.id, block, need: cNeed, free: inp.freeComplete, where: 'complete', extractOnly: true });
      }
      if (block) continue;
      cumDl += j.remaining;
      cumC += j.total;
    }
  }
  return out;
}

const ARCHIVE = /\.(rar|r\d{2,3}|7z|zip|\d{3}|tar|gz|bz2|xz)$/i;
const PLAIN = /\.(mkv|mp4|m4v|avi|mov|wmv|ts|m2ts|iso|img|bin|nfo|sfv|srr|srt|sub|idx|txt|jpg|jpeg|png|gif|mp3|flac|m4a|aac|ogg|wav|epub|pdf|cbr|cbz|exe|msi|nzb|par2|url)$/i;

/** Wird diese Datei voraussichtlich entpackt? Verschleierte Namen zählen vorsichtshalber als Archiv. */
export function looksLikeArchive(name: string | null | undefined): boolean {
  if (!name) return true;
  if (ARCHIVE.test(name)) return true;
  if (PLAIN.test(name)) return false;
  return true;
}

/** Freier Platz und Laufwerkskennung eines Ordners (nicht vorhandene Ordner: nächster vorhandener Elternordner). */
export async function volumeInfo(dir: string): Promise<{ free: number; dev: number } | null> {
  let d = dir;
  for (let i = 0; i < 64; i++) {
    try {
      const [sf, st] = await Promise.all([fs.statfs(d), fs.stat(d)]);
      return { free: sf.bavail * sf.bsize, dev: st.dev };
    } catch {
      const up = dirname(d);
      if (up === d || d === parse(d).root) return null;
      d = up;
    }
  }
  return null;
}
