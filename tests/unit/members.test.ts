import { describe, expect, it } from 'vitest';
import { passwordSchema, generateTemporaryPassword } from '../../src/auth/passwordPolicy.js';
import { regionOfUserPool } from '../../src/auth/loginAdmin.js';
import { APP_CODES } from '../../src/constants/appCatalog.js';
import { actionsForApps, APP_ACTIONS, DEPARTMENT_APP_CODES } from '../../src/modules/departments/appActions.js';
import { inviteMail } from '../../src/modules/users/index.js';
import { linesToMail, smtpSettings } from '../../src/modules/shared/mailer.js';

describe('department app actions', () => {
  it('maps every catalog app and the team capability', () => {
    for (const code of APP_CODES) expect(APP_ACTIONS[code], code).toBeDefined();
    expect(DEPARTMENT_APP_CODES).toContain('team');
  });
  it('always grants company.read; team grants users.manage; actions are unique', () => {
    expect(actionsForApps([])).toEqual(['company.read']);
    expect(actionsForApps(['team'])).toEqual(['company.read', 'users.manage']);
    const crm = actionsForApps(['crm', 'crm', 'quotation']);
    expect(new Set(crm).size).toBe(crm.length);
    expect(crm).toEqual(expect.arrayContaining(['quotations.write', 'hire_agreements.write', 'customers.read']));
    expect(crm).not.toContain('users.manage');
  });
});

describe('temporary passwords', () => {
  it('always meet the password policy and differ', () => {
    const seen = new Set<string>();
    for (let i = 0; i < 200; i += 1) {
      const p = generateTemporaryPassword();
      expect(passwordSchema.safeParse(p).success, p).toBe(true);
      seen.add(p);
    }
    expect(seen.size).toBe(200);
  });
});

describe('mail', () => {
  it('the invitation names the company, code, email, temporary password and sign-in link', () => {
    const m = inviteMail({
      companyName: 'XYZ <Rentals>', companyCode: 'XYZ-0001', displayName: 'Sam', email: 'sam@x.test', password: 'Abc123defGH',
      signInUrl: 'https://app.test/login',
    });
    expect(m.subject).toBe('Your AxleOps account for XYZ <Rentals>');
    for (const part of ['Company code: XYZ-0001', 'Email: sam@x.test', 'Temporary password: Abc123defGH', 'Sign in: https://app.test/login',
      'The temporary password works only until you set your own.']) {
      expect(m.text).toContain(part);
    }
    expect(m.html).toContain('XYZ &lt;Rentals&gt;');
    expect(linesToMail(['a', '', 'b']).text).toBe('a\n\nb');
  });
  it('SMTP_* variables override the demo settings', () => {
    expect(smtpSettings({})).toMatchObject({ host: 'smtp.gmail.com', port: 587, secure: false, fromName: 'AxleOps' });
    expect(smtpSettings({ SMTP_HOST: 'mail.example', SMTP_PORT: '465', SMTP_USER: 'u', SMTP_PASS: 'p' }))
      .toMatchObject({ host: 'mail.example', port: 465, secure: true, user: 'u', pass: 'p' });
  });
  it('reads the Cognito region from the pool id', () => {
    expect(regionOfUserPool('ap-south-1_AbCdEf')).toBe('ap-south-1');
    expect(regionOfUserPool('nonsense')).toBeUndefined();
  });
});
