import { AppError } from '../../errors.js';

/**
 * QR printed on a collection note: `AXLEOPS-CN:<orgId>:<collectionNoteId>:<note number>:<fleetNo>`.
 * The fleet number is the remainder (it may contain colons). The note's machine and number never change, so a printed
 * note stays valid; it is refused once the note is picked up, collected or cancelled.
 */
export const CN_QR_PREFIX = 'AXLEOPS-CN';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function collectionQrPayload(orgId: string, noteId: string, number: string, fleetNo: string): string {
  return `${CN_QR_PREFIX}:${orgId}:${noteId}:${number}:${fleetNo}`;
}

export interface ParsedCollectionQr { orgId: string; noteId: string; number: string; fleetNo: string }

export const isCollectionQr = (raw: unknown): boolean => typeof raw === 'string' && raw.startsWith(`${CN_QR_PREFIX}:`);

/** Strict parse; anything that is not a collection note QR is QR_INVALID (a machine QR gets a message saying so). */
export function parseCollectionQr(raw: unknown): ParsedCollectionQr {
  const bad = (msg = 'This is not a collection note QR code') => new AppError('QR_INVALID', msg, { payload: 'qr_invalid' });
  if (typeof raw === 'string' && raw.startsWith('AXLEOPS-FLEET:')) {
    throw bad('This is the machine QR. Scan the QR printed on the collection note.');
  }
  if (typeof raw !== 'string' || raw.length > 1024 || !isCollectionQr(raw)) throw bad();
  const parts = raw.slice(CN_QR_PREFIX.length + 1).split(':');
  if (parts.length < 4) throw bad();
  const [orgId, noteId, number, ...fleet] = parts;
  const fleetNo = fleet.join(':');
  if (!UUID_RE.test(orgId) || !UUID_RE.test(noteId) || !number.trim() || !fleetNo.trim()) throw bad();
  return { orgId: orgId.toLowerCase(), noteId: noteId.toLowerCase(), number, fleetNo };
}
