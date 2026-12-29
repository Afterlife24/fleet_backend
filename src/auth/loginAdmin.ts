// Creates sign-in logins for members and sets their passwords, behind one small interface:
// * oidc: Amazon Cognito admin API (AdminCreateUser with MessageAction SUPPRESS, AdminSetUserPassword Permanent), so the
//   member signs in with the normal USER_PASSWORD_AUTH flow. Needs the user pool id (COGNITO_USER_POOL_ID).
// * development-fixture: the local dev credentials file (scrypt hashes), the same store POST /dev/session checks.
import {
  AdminCreateUserCommand,
  AdminDeleteUserCommand,
  AdminSetUserPasswordCommand,
  CognitoIdentityProviderClient,
  InvalidPasswordException,
  UserNotFoundException,
  UsernameExistsException,
} from '@aws-sdk/client-cognito-identity-provider';
import { AppError } from '../errors.js';
import { addDevCredential, removeDevCredential, setDevCredentialPassword } from './devCredentials.js';
import { devFixtureSubject } from './devFixtureAuth.js';

export interface LoginRef {
  /** users.id */
  userId: string;
  /** users.normalized_email */
  email: string;
  /** users.auth_subject */
  subject: string;
}

export interface LoginAdmin {
  /** Creates a login with a permanent password. Resolves to what goes into users.auth_provider / auth_subject. */
  createLogin(input: { userId: string; email: string; password: string }): Promise<{ provider: string; subject: string }>;
  /** Replaces the password (permanent); the previous password stops working. */
  setPassword(login: LoginRef, password: string): Promise<void>;
  /** Removes a login created by `createLogin` (used when the user row could not be saved). Never throws. */
  deleteLogin(login: LoginRef): Promise<void>;
}

const DEV_SUBJECT_RE = /^dev-fixture:([0-9a-f-]{36})$/i;

/** Development-fixture logins in the local credentials file. */
export function createDevLoginAdmin(file: string): LoginAdmin {
  return {
    async createLogin({ userId, email, password }) {
      try {
        addDevCredential(file, email, userId, password);
      } catch {
        throw new AppError('DUPLICATE', 'A user with this email already exists', { email: 'duplicate' });
      }
      return { provider: 'development-fixture', subject: devFixtureSubject(userId) };
    },
    async setPassword(login, password) {
      const id = DEV_SUBJECT_RE.exec(login.subject)?.[1];
      if (!id) throw new AppError('BUSINESS_RULE', 'This account signs in another way; its password cannot be set here');
      try {
        setDevCredentialPassword(file, id, login.email, password);
      } catch {
        throw new AppError('DUPLICATE', 'Another login already uses this email', { email: 'duplicate' });
      }
    },
    async deleteLogin(login) {
      const id = DEV_SUBJECT_RE.exec(login.subject)?.[1];
      if (id) removeDevCredential(file, id);
    },
  };
}

/** Minimal client surface, so tests can pass a fake. */
export interface CognitoLike {
  send(command: unknown): Promise<unknown>;
}

const unavailable = () =>
  new AppError('SERVICE_UNAVAILABLE', 'The sign-in service is unavailable; try again in a moment', {}, true);

/** Region of a pool id such as `ap-south-1_AbCdEf`. */
export function regionOfUserPool(userPoolId: string): string | undefined {
  const region = userPoolId.split('_')[0];
  return /^[a-z]{2}(-[a-z]+)+-\d$/.test(region) ? region : undefined;
}

/** Amazon Cognito user pool logins. */
export function createCognitoLoginAdmin(userPoolId: string, client?: CognitoLike): LoginAdmin {
  const cognito: CognitoLike =
    client ?? (new CognitoIdentityProviderClient({ region: regionOfUserPool(userPoolId) }) as unknown as CognitoLike);
  const setPassword = async (email: string, password: string): Promise<void> => {
    try {
      await cognito.send(new AdminSetUserPasswordCommand({ UserPoolId: userPoolId, Username: email, Password: password, Permanent: true }));
    } catch (err) {
      if (err instanceof InvalidPasswordException) {
        throw new AppError('VALIDATION_ERROR', 'The password does not meet the password rules', { newPassword: 'weak' });
      }
      if (err instanceof UserNotFoundException) throw new AppError('NOT_FOUND', 'The sign-in account was not found');
      throw unavailable();
    }
  };
  const remove = async (email: string): Promise<void> => {
    try {
      await cognito.send(new AdminDeleteUserCommand({ UserPoolId: userPoolId, Username: email }));
    } catch {
      // best effort: an orphaned login without a user row cannot sign in (identity_resolver finds no user)
    }
  };
  return {
    async createLogin({ email, password }) {
      let created: { User?: { Attributes?: { Name?: string; Value?: string }[] } };
      try {
        created = (await cognito.send(new AdminCreateUserCommand({
          UserPoolId: userPoolId,
          Username: email,
          UserAttributes: [{ Name: 'email', Value: email }, { Name: 'email_verified', Value: 'true' }],
          MessageAction: 'SUPPRESS',
        }))) as typeof created;
      } catch (err) {
        if (err instanceof UsernameExistsException) {
          throw new AppError('DUPLICATE', 'A user with this email already exists', { email: 'duplicate' });
        }
        throw unavailable();
      }
      const sub = created.User?.Attributes?.find((a) => a.Name === 'sub')?.Value;
      if (!sub) {
        await remove(email);
        throw unavailable();
      }
      try {
        await setPassword(email, password);
      } catch (err) {
        await remove(email);
        throw err;
      }
      return { provider: 'oidc', subject: sub };
    },
    setPassword: (login, password) => setPassword(login.email, password),
    deleteLogin: (login) => remove(login.email),
  };
}
