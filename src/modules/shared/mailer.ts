// Outgoing email (member invitations, temporary passwords, password reset codes) through SMTP with nodemailer.
//
// Tests never send: every message goes to an in-memory outbox (`sentMail()` / `clearSentMail()`). In local development
// the subject, the recipient and the secret the mail carries (temporary password or reset code) are also printed to the
// console, so a developer can continue when SMTP is not reachable. Callers send only after their transaction committed
// and report a failed send to the client (with a way to resend); `sendMail` never throws.
import nodemailer, { type Transporter } from 'nodemailer';

// ---------------------------------------------------------------------------------------------------------------- DEMO
// DEMO ONLY: the owner asked for these in code. Move to env (SMTP_*) and rotate the app password after the demo.
const DEMO_SMTP = {
  host: 'smtp.gmail.com',
  port: 587,
  secure: false,
  user: 'dhanushvardhan2002@gmail.com',
  pass: 'uovydxvdkmiifnfi',
  fromName: 'AxleOps',
} as const;
// ------------------------------------------------------------------------------------------------------------ END DEMO

export interface MailMessage {
  to: string;
  subject: string;
  text: string;
  html?: string;
  /**
   * Development only: the secret this mail carries (temporary password or reset code), printed to the console with the
   * subject and recipient. Never logged in production or tests.
   */
  devSecret?: string;
}

export interface SentMail extends Omit<MailMessage, 'devSecret'> {
  from: string;
  sentAt: Date;
}

export type MailResult = { sent: true } | { sent: false; error: string };

/** SMTP settings: SMTP_HOST / SMTP_PORT / SMTP_USER / SMTP_PASS / SMTP_FROM_NAME override the demo block when set. */
export function smtpSettings(env: NodeJS.ProcessEnv = process.env) {
  const val = (name: string): string | undefined => (env[name] && env[name]!.trim() !== '' ? env[name]!.trim() : undefined);
  const port = Number(val('SMTP_PORT') ?? DEMO_SMTP.port);
  return {
    host: val('SMTP_HOST') ?? DEMO_SMTP.host,
    port,
    secure: val('SMTP_SECURE') ? val('SMTP_SECURE') === 'true' : port === 465 ? true : DEMO_SMTP.secure,
    user: val('SMTP_USER') ?? DEMO_SMTP.user,
    pass: val('SMTP_PASS') ?? DEMO_SMTP.pass,
    fromName: val('SMTP_FROM_NAME') ?? DEMO_SMTP.fromName,
  };
}

const outbox: SentMail[] = [];
let failNextSends = 0;

/** True when mails go to the in-memory outbox instead of SMTP (tests, or MAIL_DRIVER=outbox). */
export function usesOutbox(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.NODE_ENV === 'test' || env.VITEST !== undefined || env.MAIL_DRIVER === 'outbox';
}

/** Test helper: the mails "sent" so far, oldest first. */
export function sentMail(): readonly SentMail[] {
  return outbox;
}

/** Test helper: empties the outbox. */
export function clearSentMail(): void {
  outbox.length = 0;
  failNextSends = 0;
}

/** Test helper: the next `count` sends fail as if the SMTP server were unreachable. */
export function failNextMail(count = 1): void {
  failNextSends = count;
}

let transporter: Transporter | undefined;
function smtpTransport(): Transporter {
  if (!transporter) {
    const s = smtpSettings();
    transporter = nodemailer.createTransport({
      host: s.host,
      port: s.port,
      secure: s.secure,
      requireTLS: !s.secure,
      auth: { user: s.user, pass: s.pass },
      // Stay well inside the Lambda / API gateway timeout.
      connectionTimeout: 10_000,
      greetingTimeout: 10_000,
      socketTimeout: 15_000,
    });
  }
  return transporter;
}

function devConsole(message: MailMessage, outcome: string): void {
  if (process.env.NODE_ENV !== 'development') return;
  const secret = message.devSecret ? `\n  secret:  ${message.devSecret}` : '';
  console.info(`\n[mail:${outcome}] to: ${message.to}\n  subject: ${message.subject}${secret}\n`);
}

/** Sends one mail. Resolves to `{ sent: false, error }` instead of throwing, so callers can report it to the client. */
export async function sendMail(message: MailMessage): Promise<MailResult> {
  const s = smtpSettings();
  const from = `"${s.fromName}" <${s.user}>`;
  const mail = { to: message.to, subject: message.subject, text: message.text, html: message.html };
  if (usesOutbox()) {
    if (failNextSends > 0) {
      failNextSends -= 1;
      return { sent: false, error: 'outbox_failure' };
    }
    outbox.push({ ...mail, from, sentAt: new Date() });
    devConsole(message, 'outbox');
    return { sent: true };
  }
  try {
    await smtpTransport().sendMail({ from, to: mail.to, subject: mail.subject, text: mail.text, html: mail.html });
    devConsole(message, 'sent');
    return { sent: true };
  } catch (err) {
    devConsole(message, 'FAILED');
    const code = (err as { code?: unknown }).code;
    return { sent: false, error: typeof code === 'string' ? code : 'smtp_error' };
  }
}

const escapeHtml = (s: string): string =>
  s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] as string);

/** Plain text plus a simple HTML version built from the same lines (values are HTML-escaped). */
export function linesToMail(lines: readonly string[]): { text: string; html: string } {
  return {
    text: lines.join('\n'),
    html: `<div style="font-family:Arial,sans-serif;font-size:14px;line-height:1.5">${lines
      .map((l) => (l === '' ? '<br>' : `<div>${escapeHtml(l)}</div>`))
      .join('')}</div>`,
  };
}
