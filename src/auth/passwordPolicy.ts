// The sign-in password rule. Matches the Cognito user pool policy (infra/cognito.yml): at least 10 characters
// with an uppercase letter, a lowercase letter and a digit. Checked by local sign-up; Cognito checks it in production.
import { z } from 'zod';

export const PASSWORD_MIN_LENGTH = 10;

export const passwordSchema = z
  .string()
  .min(PASSWORD_MIN_LENGTH, 'too_short')
  .max(256)
  .refine((p) => /[A-Z]/.test(p) && /[a-z]/.test(p) && /[0-9]/.test(p), 'weak');
