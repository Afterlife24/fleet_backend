import { AppError } from '../../errors.js';

export const FLEET_QR_PREFIX = 'AXLEOPS-FLEET';
export const GATE_QR_PREFIX = 'AXLEOPS-GATE';
/** Printed on collection notes (src/modules/collection/qr.ts) and delivery notes (documents/reports.ts). */
export const CN_QR_PREFIX = 'AXLEOPS-CN';
export const DN_QR_PREFIX = 'AXLEOPS-DN';
export const MAX_QR_LENGTH = 512;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type ParsedQr =
  | { kind: 'FLEET'; orgId: string; machineId: string; fleetNo: string }
  | { kind: 'GATE_PASS'; orgId: string; passId: string; reference: string }
  /** Collection note QR: the guard scans it at Gate IN. */
  | { kind: 'COLLECTION_NOTE'; orgId: string; noteId: string; number: string; fleetNo: string }
  /** Delivery note QR: the guard scans it at Gate OUT. */
  | { kind: 'DELIVERY_NOTE'; orgId: string; noteId: string; fleetNo: string };

const invalid = (message = 'The QR code is not valid for this company'): AppError =>
  new AppError('QR_INVALID', message, { payload: 'qr_invalid' });

/**
 * Strict parse of the two canonical formats (same shapes as src/services/collectionCore.ts and gatePassCore.ts):
 *   `AXLEOPS-FLEET:<orgId>:<machineId>:<fleetNo>` (fleetNo is the remainder and may itself contain colons)
 *   `AXLEOPS-GATE:<orgId>:<gatePassId>:<reference>` (exactly four parts)
 *   `AXLEOPS-CN:<orgId>:<collectionNoteId>:<note number>:<fleetNo>` (collection note, for Gate IN)
 *   `AXLEOPS-DN:<orgId>:<deliveryNoteId>:<QT>:<date>:<fleetNo>[|<customer>]` (delivery note, for Gate OUT)
 * Company and entity ids must be UUIDs. Anything else throws QR_INVALID.
 */
export function parseQr(raw: unknown): ParsedQr {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > MAX_QR_LENGTH) throw invalid('The QR code format is not recognised');
  if (raw.startsWith(`${FLEET_QR_PREFIX}:`)) {
    const rest = raw.slice(FLEET_QR_PREFIX.length + 1);
    const i1 = rest.indexOf(':');
    const i2 = i1 < 0 ? -1 : rest.indexOf(':', i1 + 1);
    if (i1 < 0 || i2 < 0) throw invalid('The QR code format is not recognised');
    const orgId = rest.slice(0, i1);
    const machineId = rest.slice(i1 + 1, i2);
    const fleetNo = rest.slice(i2 + 1);
    if (!UUID_RE.test(orgId) || !UUID_RE.test(machineId) || fleetNo.trim() === '') {
      throw invalid('The QR code format is not recognised');
    }
    return { kind: 'FLEET', orgId: orgId.toLowerCase(), machineId: machineId.toLowerCase(), fleetNo };
  }
  if (raw.startsWith(`${GATE_QR_PREFIX}:`)) {
    const parts = raw.split(':');
    if (parts.length !== 4 || parts.some((p) => p === '') || !UUID_RE.test(parts[1]) || !UUID_RE.test(parts[2])) {
      throw invalid('The QR code format is not recognised');
    }
    return { kind: 'GATE_PASS', orgId: parts[1].toLowerCase(), passId: parts[2].toLowerCase(), reference: parts[3] };
  }
  if (raw.startsWith(`${CN_QR_PREFIX}:`)) {
    const parts = raw.slice(CN_QR_PREFIX.length + 1).split(':');
    const [orgId, noteId, number, ...fleet] = parts;
    const fleetNo = fleet.join(':');
    if (parts.length < 4 || !UUID_RE.test(orgId) || !UUID_RE.test(noteId) || !number?.trim() || !fleetNo.trim()) {
      throw invalid('The QR code format is not recognised');
    }
    return { kind: 'COLLECTION_NOTE', orgId: orgId.toLowerCase(), noteId: noteId.toLowerCase(), number, fleetNo };
  }
  if (raw.startsWith(`${DN_QR_PREFIX}:`)) {
    const bar = raw.lastIndexOf('|');
    const parts = raw.slice(DN_QR_PREFIX.length + 1, bar >= 0 ? bar : undefined).split(':');
    const [orgId, noteId, , , ...fleet] = parts;
    const fleetNo = fleet.join(':');
    if (parts.length < 5 || !UUID_RE.test(orgId) || !UUID_RE.test(noteId) || !fleetNo.trim()) {
      throw invalid('The QR code format is not recognised');
    }
    return { kind: 'DELIVERY_NOTE', orgId: orgId.toLowerCase(), noteId: noteId.toLowerCase(), fleetNo };
  }
  throw invalid('The QR code format is not recognised');
}

export const normalizeFleetNo = (s: string): string => s.trim().toLowerCase();

export { invalid as qrInvalid };
