import { describe, expect, it } from 'vitest';
import { escapeHtml, inviteEmail, passwordResetEmail } from '../../src/modules/shared/emailTemplates.js';

const invite = {
  companyName: 'XYZ Rentals', companyCode: 'XYZ-0001', memberName: 'Sam Lee', email: 'sam@x.test',
  temporaryPassword: 'Abc123defGH', signInUrl: 'https://app.test/login',
};
const reset = { companyName: 'XYZ Rentals', companyCode: 'XYZ-0001', email: 'sam@x.test', memberName: 'Sam Lee', code: '042917', expiresInMinutes: 15 };

describe('escapeHtml', () => {
  it('escapes the five HTML metacharacters', () => {
    expect(escapeHtml(`<b>X & Y</b> "q" 'a'`)).toBe('&lt;b&gt;X &amp; Y&lt;/b&gt; &quot;q&quot; &#39;a&#39;');
  });
});

describe('inviteEmail', () => {
  it('keeps the subject and carries every value in text and html', () => {
    const m = inviteEmail(invite);
    expect(m.subject).toBe('Your AxleOps account for XYZ Rentals');
    for (const part of ['Company code: XYZ-0001', 'Email: sam@x.test', 'Temporary password: Abc123defGH', 'Sign in: https://app.test/login',
      "You're invited to XYZ Rentals", 'Your company added you to AxleOps, the fleet rental workspace.',
      '1. Sign in with your email and the temporary password.', '2. Choose your own password.', '3. Start working.',
      'The temporary password works only until you set your own.',
      'Sent by AxleOps for XYZ Rentals (XYZ-0001). You are receiving this because an administrator added you.']) {
      expect(m.text).toContain(part);
    }
    for (const part of ['XYZ-0001', 'sam@x.test', 'Abc123defGH', 'Sam Lee', 'Sign in to AxleOps', 'AxleOps',
      'Your company code and temporary password', 'You&#39;re invited to XYZ Rentals']) {
      expect(m.html).toContain(part);
    }
    expect(m.html).toContain('href="https://app.test/login"');
    expect(m.html).toContain('max-width:560px');
    expect(m.html).not.toMatch(/<img/i);
  });

  it('names the inviter when given', () => {
    const m = inviteEmail({ ...invite, invitedBy: 'Olivia Owner' });
    expect(m.text).toContain('Olivia Owner added you to AxleOps, the fleet rental workspace.');
    expect(m.html).toContain('Olivia Owner added you to AxleOps');
  });

  it('escapes user-supplied values in the html', () => {
    const m = inviteEmail({ ...invite, companyName: '<b>X & Y</b>', memberName: '<script>alert(1)</script>', invitedBy: '"Eve"' });
    expect(m.html).toContain('&lt;b&gt;X &amp; Y&lt;/b&gt;');
    expect(m.html).not.toContain('<b>X & Y</b>');
    expect(m.html).not.toContain('<script>');
    expect(m.html).toContain('&quot;Eve&quot;');
    expect(m.subject).toBe('Your AxleOps account for <b>X & Y</b>');
    expect(m.text).toContain('<b>X & Y</b>');
  });

  it('never puts a non-http link in the button', () => {
    const m = inviteEmail({ ...invite, signInUrl: 'javascript:alert(1)' });
    expect(m.html).not.toContain('javascript:');
    expect(m.html).toContain('href="#"');
  });
});

describe('passwordResetEmail', () => {
  it('keeps the subject and carries the code in text and html', () => {
    const m = passwordResetEmail(reset);
    expect(m.subject).toBe('Your AxleOps password reset code');
    expect(m.text).toMatch(/^042917$/m);
    for (const part of ['Reset your password', 'Use this code to set a new password for your XYZ Rentals account.',
      'The code expires in 15 minutes.', "If you didn't ask for this, you can ignore this email. Your password stays the same.",
      'Sent by AxleOps for XYZ Rentals (XYZ-0001). You are receiving this because someone asked to reset the password for sam@x.test.']) {
      expect(m.text).toContain(part);
    }
    expect(m.html).toContain('>042917<');
    expect(m.html).toContain('font-size:32px');
    expect(m.html).toContain('letter-spacing:6px');
    expect(m.html).toContain('The code expires in 15 minutes.');
    expect(m.html).toContain('XYZ-0001');
    expect(m.html).toContain('sam@x.test');
  });

  it('works without a member name and escapes the company name', () => {
    const m = passwordResetEmail({ ...reset, memberName: undefined, companyName: '<b>X & Y</b>' });
    expect(m.text).not.toContain('Hi ');
    expect(m.html).toContain('&lt;b&gt;X &amp; Y&lt;/b&gt;');
    expect(m.html).not.toContain('<b>X & Y</b>');
  });
});
