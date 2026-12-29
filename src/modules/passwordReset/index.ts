// Forgot password, without signing in (mounted before the auth middleware):
// - POST /auth/forgot-password {email, companyCode}: always the same 200 answer (no account enumeration). When an active
//   user with that email belongs to that company, a 6-digit code is emailed. Only its SHA-256 hash is stored; it expires
//   after 15 minutes, allows 5 attempts, and a new code replaces the previous one. At most 3 codes per user per hour.
// - POST /auth/reset-password {email, companyCode, code, newPassword}: sets the permanent password, clears
//   must_change_password and uses the code up. Any wrong part -> 422 "The code is wrong or has expired".
// The company is found by its code first (fleet_organization_by_code, no tenant context); everything else runs in
// withTransaction(orgId) under row-level security.
import { createHash, randomInt, randomUUID, timingSafeEqual } from 'node:crypto';
import { Router } from 'express';
import { z } from 'zod';
import type { LoginAdmin } from '../../auth/loginAdmin.js';
import { passwordSchema } from '../../auth/passwordPolicy.js';
import { queryWithoutTenant, withTransaction } from '../../db/tx.js';
import { AppError } from '../../errors.js';
import { recordAudit } from '../shared/audit.js';
import { passwordResetEmail } from '../shared/emailTemplates.js';
import { sendMail, type MailMessage } from '../shared/mailer.js';

export const RESET_CODE_TTL_MINUTES = 15;
export const RESET_CODE_MAX_ATTEMPTS = 5;
export const RESET_CODES_PER_HOUR = 3;
export const FORGOT_PASSWORD_MESSAGE =
  'If an account with this email exists in that company, we have emailed a 6-digit code. It expires in 15 minutes.';
export const RESET_DONE_MESSAGE = 'Your password has been changed. Sign in with your new password.';

const emailSchema = z.string().trim().toLowerCase().pipe(z.email().max(254));
const companyCodeSchema = z.string().trim().min(1).max(40);
const forgotSchema = z.object({ email: emailSchema, companyCode: companyCodeSchema }).strict();
const resetSchema = z
  .object({ email: emailSchema, companyCode: companyCodeSchema, code: z.string().trim().min(1).max(20), newPassword: passwordSchema })
  .strict();

const wrongCode = () => new AppError('VALIDATION_ERROR', 'The code is wrong or has expired', { code: 'invalid' });

/** The stored hash: SHA-256 of the row id and the code, so equal codes never share a hash. */
export function hashResetCode(rowId: string, code: string): string {
  return createHash('sha256').update(`${rowId}:${code}`).digest('hex');
}

async function findCompany(code: string): Promise<{ org_id: string; org_name: string; org_code: string } | undefined> {
  return (await queryWithoutTenant<{ org_id: string; org_name: string; org_code: string }>(
    'SELECT org_id, org_name, org_code FROM fleet_organization_by_code($1)', [code],
  ))[0];
}

interface UserRow {
  id: string;
  display_name: string;
  normalized_email: string;
  auth_subject: string;
  status: string;
}

export function passwordResetRouter(deps: { loginAdmin?: LoginAdmin }): Router {
  const router = Router();

  router.post('/auth/forgot-password', async (req, res) => {
    const input = forgotSchema.parse(req.body ?? {});
    const org = await findCompany(input.companyCode);
    let mail: MailMessage | undefined;
    if (org) {
      mail = await withTransaction(org.org_id, async (tx) => {
        const user = (await tx.query<UserRow>(
          'SELECT id, display_name, normalized_email, auth_subject, status FROM users WHERE normalized_email = $1 FOR UPDATE',
          [input.email],
        )).rows[0];
        if (!user || user.status !== 'ACTIVE') return undefined;
        const recent = await tx.query<{ n: number }>(
          `SELECT count(*)::int AS n FROM password_reset_codes WHERE user_id = $1 AND created_at > now() - interval '1 hour'`,
          [user.id],
        );
        if (recent.rows[0].n >= RESET_CODES_PER_HOUR) return undefined;
        await tx.query('UPDATE password_reset_codes SET consumed_at = now() WHERE user_id = $1 AND consumed_at IS NULL', [user.id]);
        const id = randomUUID();
        const code = String(randomInt(0, 1_000_000)).padStart(6, '0');
        await tx.query(
          `INSERT INTO password_reset_codes (id, org_id, user_id, code_hash, expires_at)
           VALUES ($1, $2, $3, $4, now() + make_interval(mins => $5))`,
          [id, org.org_id, user.id, hashResetCode(id, code), RESET_CODE_TTL_MINUTES],
        );
        await recordAudit(tx, org.org_id, {
          actorUserId: user.id,
          action: 'user.password_reset_requested',
          entityType: 'user',
          entityId: user.id,
          correlationId: req.correlationId,
        });
        const content = passwordResetEmail({
          companyName: org.org_name, companyCode: org.org_code, email: user.normalized_email, memberName: user.display_name,
          code, expiresInMinutes: RESET_CODE_TTL_MINUTES,
        });
        return { to: user.normalized_email, ...content, devSecret: `reset code ${code}` };
      });
    }
    if (mail) {
      const sent = await sendMail(mail);
      if (!sent.sent) req.log.warn({ error: sent.error }, 'password reset email could not be sent');
    }
    res.status(200).json({ ok: true, message: FORGOT_PASSWORD_MESSAGE });
  });

  router.post('/auth/reset-password', async (req, res) => {
    const input = resetSchema.parse(req.body ?? {});
    if (!deps.loginAdmin) throw new AppError('SERVICE_UNAVAILABLE', 'Password reset is not configured on this server');
    const admin = deps.loginAdmin;
    const org = await findCompany(input.companyCode);
    if (!org) throw wrongCode();
    const ok = await withTransaction(org.org_id, async (tx) => {
      const user = (await tx.query<UserRow>(
        'SELECT id, display_name, normalized_email, auth_subject, status FROM users WHERE normalized_email = $1 FOR UPDATE',
        [input.email],
      )).rows[0];
      if (!user || user.status !== 'ACTIVE') return false;
      const row = (await tx.query<{ id: string; code_hash: string; attempts: number; expired: boolean }>(
        `SELECT id, code_hash, attempts, expires_at <= now() AS expired FROM password_reset_codes
          WHERE user_id = $1 AND consumed_at IS NULL FOR UPDATE`,
        [user.id],
      )).rows[0];
      if (!row || row.expired || row.attempts >= RESET_CODE_MAX_ATTEMPTS) return false;
      const given = Buffer.from(hashResetCode(row.id, input.code), 'hex');
      if (!/^\d{6}$/.test(input.code) || !timingSafeEqual(given, Buffer.from(row.code_hash, 'hex'))) {
        // Counted even though the request fails: this transaction commits, then the handler answers 422.
        await tx.query(
          `UPDATE password_reset_codes SET attempts = attempts + 1,
                  consumed_at = CASE WHEN attempts + 1 >= $2 THEN now() ELSE consumed_at END
            WHERE id = $1`,
          [row.id, RESET_CODE_MAX_ATTEMPTS],
        );
        return false;
      }
      await admin.setPassword({ userId: user.id, email: user.normalized_email, subject: user.auth_subject }, input.newPassword);
      await tx.query('UPDATE password_reset_codes SET consumed_at = now() WHERE id = $1', [row.id]);
      await tx.query(
        `UPDATE users SET must_change_password = false, updated_at = now(), row_version = row_version + 1 WHERE id = $1`,
        [user.id],
      );
      await recordAudit(tx, org.org_id, {
        actorUserId: user.id,
        action: 'user.password_reset',
        entityType: 'user',
        entityId: user.id,
        correlationId: req.correlationId,
      });
      return true;
    });
    if (!ok) throw wrongCode();
    res.status(200).json({ ok: true, message: RESET_DONE_MESSAGE });
  });

  return router;
}
