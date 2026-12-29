// The sign-in password rule. Matches the Cognito user pool policy (infra/cognito.yml): at least 10 characters
// with an uppercase letter, a lowercase letter and a digit. Checked by local sign-up; Cognito checks it in production.
import { randomInt } from 'node:crypto';
import { z } from 'zod';

export const PASSWORD_MIN_LENGTH = 10;

export const passwordSchema = z
  .string()
  .min(PASSWORD_MIN_LENGTH, 'too_short')
  .max(256)
  .refine((p) => /[A-Z]/.test(p) && /[a-z]/.test(p) && /[0-9]/.test(p), 'weak');

// No look-alike characters (0/O, 1/l/I), so a password typed from an email is not mistyped.
const UPPER = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
const LOWER = 'abcdefghijkmnopqrstuvwxyz';
const DIGITS = '23456789';
const ALL = UPPER + LOWER + DIGITS;

/** A random 14-character temporary password that meets `passwordSchema` (cryptographic randomness). */
export function generateTemporaryPassword(length = 14): string {
  const pick = (set: string): string => set[randomInt(set.length)];
  const chars = [pick(UPPER), pick(LOWER), pick(DIGITS)];
  while (chars.length < Math.max(length, PASSWORD_MIN_LENGTH)) chars.push(pick(ALL));
  for (let i = chars.length - 1; i > 0; i -= 1) {
    const j = randomInt(i + 1);
    [chars[i], chars[j]] = [chars[j], chars[i]];
  }
  return chars.join('');
}
