import type { TxClient } from '../../db/tx.js';

/**
 * Today's calendar date (YYYY-MM-DD) in the company's own time zone (`organizations.timezone`).
 * Business dates (invoice date, agreement date, report date) use this instead of the server's UTC date,
 * so a company in Dubai or Singapore gets the right "today" after local midnight.
 */
export async function companyToday(tx: TxClient, orgId: string): Promise<string> {
  const r = await tx.query<{ d: string }>(
    "SELECT to_char(now() AT TIME ZONE timezone, 'YYYY-MM-DD') AS d FROM organizations WHERE id = $1",
    [orgId],
  );
  if (r.rows.length === 0) throw new Error('Company not found');
  return r.rows[0].d;
}

/** True when `value` is an IANA time zone name the runtime understands (e.g. Asia/Dubai). */
export function isTimeZone(value: string): boolean {
  try {
    new Intl.DateTimeFormat('en', { timeZone: value });
    return true;
  } catch {
    return false;
  }
}
