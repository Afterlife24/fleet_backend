// Transactional email templates (member invitation, password reset code). Each template returns a subject, a plain-text
// body and an HTML body with the same content.
//
// The HTML is built for email clients, not browsers: nested tables for layout, inline CSS only (the single <style> block
// holds an optional mobile media query that clients may drop), no external images, and a padded-table button that
// renders in Outlook without VML. Every interpolated value goes through escapeHtml, because company and member names are
// typed by users.

export interface RenderedEmail {
  subject: string;
  text: string;
  html: string;
}

export interface InviteEmailInput {
  companyName: string;
  companyCode: string;
  memberName: string;
  email: string;
  temporaryPassword: string;
  signInUrl: string;
  /** Display name of the person who added the member; "Your company" when absent. */
  invitedBy?: string;
}

export interface PasswordResetEmailInput {
  companyName: string;
  companyCode: string;
  /** Email address the reset was requested for (named in the footer). */
  email: string;
  memberName?: string;
  code: string;
  expiresInMinutes: number;
}

const BRAND = '#575cf0';
const BRAND_SOFT = '#f1f2fe';
const PAGE = '#f4f5f7';
const TEXT = '#1f2330';
const MUTED = '#6b7080';
const BORDER = '#e4e6eb';
const FONT = "-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif";
const MONO = "ui-monospace,SFMono-Regular,Menlo,Consolas,'Liberation Mono','Courier New',monospace";

/** Escapes a value for HTML text and attribute positions. */
export function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] as string);
}

/** Only http(s) links go into href; anything else becomes "#" so a bad config cannot inject a javascript: URL. */
function safeHref(url: string): string {
  return /^https?:\/\//i.test(url.trim()) ? escapeHtml(url.trim()) : '#';
}

const companyLabel = (name: string, code: string): string => (code ? `${name} (${code})` : name);

function paragraph(html: string, extra = ''): string {
  return `<p style="margin:0 0 16px 0;font-family:${FONT};font-size:15px;line-height:24px;color:${TEXT};${extra}">${html}</p>`;
}

function heading(text: string): string {
  return `<h1 style="margin:0 0 12px 0;font-family:${FONT};font-size:22px;line-height:30px;font-weight:700;color:${TEXT};">${escapeHtml(text)}</h1>`;
}

/** Bulletproof button: the padding sits on the table cell, so Outlook (Word engine) still draws a coloured box. */
function button(label: string, url: string): string {
  const href = safeHref(url);
  return `<table role="presentation" border="0" cellpadding="0" cellspacing="0" style="margin:8px 0 24px 0;border-collapse:separate;">
<tr><td align="center" bgcolor="${BRAND}" style="background-color:${BRAND};border-radius:8px;padding:12px 24px;">
<a href="${href}" target="_blank" style="display:inline-block;font-family:${FONT};font-size:15px;line-height:20px;font-weight:600;color:#ffffff;text-decoration:none;">${escapeHtml(label)}</a>
</td></tr></table>`;
}

/** Shared page: hidden preheader, grey background, centred 560px white card, wordmark header and footer. */
function layout(input: { title: string; preheader: string; companyName: string; body: string; footer: string }): string {
  const company = escapeHtml(input.companyName);
  return `<!DOCTYPE html>
<html lang="en" xmlns="http://www.w3.org/1999/xhtml">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="x-apple-disable-message-reformatting">
<meta name="color-scheme" content="light">
<meta name="supported-color-schemes" content="light">
<title>${escapeHtml(input.title)}</title>
<style>
@media only screen and (max-width:600px){.card-pad{padding:24px 20px !important}.outer-pad{padding:16px 8px !important}}
</style>
</head>
<body style="margin:0;padding:0;background-color:${PAGE};-webkit-text-size-adjust:100%;-ms-text-size-adjust:100%;">
<div style="display:none;font-size:1px;line-height:1px;max-height:0;max-width:0;opacity:0;overflow:hidden;mso-hide:all;">${escapeHtml(input.preheader)}&#8203;&nbsp;&#8203;&nbsp;&#8203;&nbsp;&#8203;&nbsp;&#8203;&nbsp;&#8203;&nbsp;</div>
<table role="presentation" width="100%" border="0" cellpadding="0" cellspacing="0" bgcolor="${PAGE}" style="background-color:${PAGE};">
<tr><td align="center" class="outer-pad" style="padding:32px 16px;">
<!--[if mso]><table role="presentation" width="560" border="0" cellpadding="0" cellspacing="0"><tr><td><![endif]-->
<table role="presentation" width="100%" border="0" cellpadding="0" cellspacing="0" style="max-width:560px;width:100%;">
<tr><td style="padding:0 4px 16px 4px;">
<div style="font-family:${FONT};font-size:22px;line-height:28px;font-weight:800;letter-spacing:-0.3px;color:${BRAND};">AxleOps</div>
<div style="font-family:${FONT};font-size:13px;line-height:18px;color:${MUTED};">${company}</div>
</td></tr>
<tr><td class="card-pad" bgcolor="#ffffff" style="background-color:#ffffff;border:1px solid ${BORDER};border-radius:12px;padding:32px;">
${input.body}
</td></tr>
<tr><td style="padding:20px 4px 0 4px;font-family:${FONT};font-size:12px;line-height:18px;color:${MUTED};">${input.footer}</td></tr>
</table>
<!--[if mso]></td></tr></table><![endif]-->
</td></tr>
</table>
</body>
</html>`;
}

function detailRow(label: string, valueHtml: string, valueStyle: string, last: boolean): string {
  const pad = last ? '0' : '0 0 10px 0';
  return `<tr>
<td valign="top" style="padding:${pad};font-family:${FONT};font-size:13px;line-height:20px;color:${MUTED};width:150px;">${escapeHtml(label)}</td>
<td valign="top" style="padding:${pad};font-size:14px;line-height:20px;color:${TEXT};word-break:break-all;${valueStyle}">${valueHtml}</td>
</tr>`;
}

/** The invitation with the company code and temporary password (POST /users and resend-invite). */
export function inviteEmail(input: InviteEmailInput): RenderedEmail {
  const subject = `Your AxleOps account for ${input.companyName}`;
  const inviter = input.invitedBy?.trim() ? input.invitedBy.trim() : 'Your company';
  const title = `You're invited to ${input.companyName}`;
  const intro = `${inviter} added you to AxleOps, the fleet rental workspace.`;
  const steps = [
    'Sign in with your email and the temporary password.',
    'Choose your own password.',
    'Start working.',
  ];
  const note = 'The temporary password works only until you set your own.';
  const footer = `Sent by AxleOps for ${companyLabel(input.companyName, input.companyCode)}. You are receiving this because an administrator added you.`;

  const text = [
    `Hi ${input.memberName},`,
    '',
    title,
    intro,
    '',
    `Company code: ${input.companyCode}`,
    `Email: ${input.email}`,
    `Temporary password: ${input.temporaryPassword}`,
    '',
    `Sign in: ${input.signInUrl}`,
    '',
    ...steps.map((s, i) => `${i + 1}. ${s}`),
    '',
    note,
    '',
    '--',
    footer,
  ].join('\n');

  const details = `<table role="presentation" width="100%" border="0" cellpadding="0" cellspacing="0" bgcolor="${BRAND_SOFT}" style="background-color:${BRAND_SOFT};border-radius:8px;margin:8px 0 24px 0;">
<tr><td style="padding:16px 20px;">
<table role="presentation" width="100%" border="0" cellpadding="0" cellspacing="0">
${detailRow('Company code', escapeHtml(input.companyCode), `font-family:${MONO};font-weight:700;`, false)}
${detailRow('Email', escapeHtml(input.email), `font-family:${FONT};`, false)}
${detailRow('Temporary password', escapeHtml(input.temporaryPassword), `font-family:${MONO};font-weight:700;letter-spacing:1px;`, true)}
</table>
</td></tr></table>`;

  const stepsHtml = `<table role="presentation" border="0" cellpadding="0" cellspacing="0" style="margin:0 0 16px 0;">
${steps
  .map(
    (s, i) => `<tr><td valign="top" style="padding:0 8px 6px 0;font-family:${FONT};font-size:14px;line-height:22px;font-weight:700;color:${BRAND};">${i + 1}.</td>
<td valign="top" style="padding:0 0 6px 0;font-family:${FONT};font-size:14px;line-height:22px;color:${TEXT};">${escapeHtml(s)}</td></tr>`,
  )
  .join('\n')}
</table>`;

  const body = [
    paragraph(`Hi ${escapeHtml(input.memberName)},`, `color:${MUTED};font-size:14px;`),
    heading(title),
    paragraph(escapeHtml(intro)),
    details,
    button('Sign in to AxleOps', input.signInUrl),
    stepsHtml,
    paragraph(escapeHtml(note), `margin:0;font-size:13px;line-height:20px;color:${MUTED};`),
  ].join('\n');

  const html = layout({
    title: subject,
    preheader: 'Your company code and temporary password',
    companyName: input.companyName,
    body,
    footer: escapeHtml(footer),
  });
  return { subject, text, html };
}

/** The 6-digit password reset code (POST /auth/forgot-password). */
export function passwordResetEmail(input: PasswordResetEmailInput): RenderedEmail {
  const subject = 'Your AxleOps password reset code';
  const title = 'Reset your password';
  const intro = `Use this code to set a new password for your ${input.companyName} account.`;
  const expiry = `The code expires in ${input.expiresInMinutes} minutes.`;
  const ignore = "If you didn't ask for this, you can ignore this email. Your password stays the same.";
  const footer = `Sent by AxleOps for ${companyLabel(input.companyName, input.companyCode)}. You are receiving this because someone asked to reset the password for ${input.email}.`;
  const greeting = input.memberName?.trim() ? `Hi ${input.memberName.trim()},` : undefined;

  const text = [
    ...(greeting ? [greeting, ''] : []),
    title,
    intro,
    '',
    // The code stays alone on its line so it is easy to copy (and to find in tests).
    input.code,
    '',
    expiry,
    ignore,
    '',
    '--',
    footer,
  ].join('\n');

  const codeBox = `<table role="presentation" width="100%" border="0" cellpadding="0" cellspacing="0" bgcolor="${BRAND_SOFT}" style="background-color:${BRAND_SOFT};border-radius:8px;margin:8px 0 20px 0;">
<tr><td align="center" style="padding:20px 16px;font-family:${MONO};font-size:32px;line-height:40px;font-weight:700;letter-spacing:6px;color:${TEXT};">${escapeHtml(input.code)}</td></tr>
</table>`;

  const body = [
    ...(greeting ? [paragraph(escapeHtml(greeting), `color:${MUTED};font-size:14px;`)] : []),
    heading(title),
    paragraph(escapeHtml(intro)),
    codeBox,
    paragraph(escapeHtml(expiry), 'font-weight:600;'),
    paragraph(escapeHtml(ignore), `margin:0;font-size:13px;line-height:20px;color:${MUTED};`),
  ].join('\n');

  const html = layout({
    title: subject,
    preheader: `Your password reset code. It expires in ${input.expiresInMinutes} minutes.`,
    companyName: input.companyName,
    body,
    footer: escapeHtml(footer),
  });
  return { subject, text, html };
}
