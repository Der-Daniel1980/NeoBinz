// Einstellungsdatei (Export/Import), Version 1 – unabhängig vom Programm nachgebaut, damit ein Test das Dateiformat
// festhält und der UI-Mock exportieren und importieren kann.
//   { format, version: 1, app, exportedAt, encrypted: false, content }
//   { format, version: 1, app, exportedAt, encrypted: true, kdf: { name: "pbkdf2-sha256", iterations, salt },
//     cipher: "aes-256-gcm", nonce, data }   data = Base64(Chiffrat + 16-Byte-Tag), AAD "neobinz-settings/1"
import { createCipheriv, createDecipheriv, pbkdf2Sync, randomBytes } from 'node:crypto';

const FORMAT = 'neobinz-settings';
const AAD = Buffer.from('neobinz-settings/1');

export interface SettingsContent { sections: string[]; secrets: boolean; settings: any }

export function sealSettings(content: SettingsContent, password: string, app = 'test'): any {
  const head = { format: FORMAT, version: 1, app, exportedAt: new Date().toISOString() };
  if (!password) return { ...head, encrypted: false, content };
  const salt = randomBytes(16);
  const nonce = randomBytes(12);
  const iterations = 600_000;
  const c = createCipheriv('aes-256-gcm', pbkdf2Sync(password, salt, iterations, 32, 'sha256'), nonce);
  c.setAAD(AAD);
  const data = Buffer.concat([c.update(JSON.stringify(content), 'utf8'), c.final(), c.getAuthTag()]);
  return {
    ...head, encrypted: true, kdf: { name: 'pbkdf2-sha256', iterations, salt: salt.toString('base64') },
    cipher: 'aes-256-gcm', nonce: nonce.toString('base64'), data: data.toString('base64'),
  };
}

/** Inhalt der Datei; null, wenn sie verschlüsselt ist und kein Passwort angegeben wurde. */
export function openSettings(file: any, password = ''): SettingsContent | null {
  if (file?.format !== FORMAT || file.version !== 1) throw new Error('Das ist keine NeoBinz-Einstellungsdatei');
  if (!file.encrypted) return file.content;
  if (!password) return null;
  if (file.kdf?.name !== 'pbkdf2-sha256' || file.cipher !== 'aes-256-gcm') throw new Error('Unbekanntes Verschlüsselungsverfahren in der Datei');
  const data = Buffer.from(file.data, 'base64');
  const key = pbkdf2Sync(password, Buffer.from(file.kdf.salt, 'base64'), file.kdf.iterations, 32, 'sha256');
  try {
    const d = createDecipheriv('aes-256-gcm', key, Buffer.from(file.nonce, 'base64'));
    d.setAAD(AAD);
    d.setAuthTag(data.subarray(-16));
    return JSON.parse(Buffer.concat([d.update(data.subarray(0, -16)), d.final()]).toString('utf8'));
  } catch {
    throw new Error('Falsches Passwort oder beschädigte Datei');
  }
}
