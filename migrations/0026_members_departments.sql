-- 0026: members with real logins, departments and password reset codes.
-- * users.must_change_password: set when a member gets a temporary password (invite / resend); cleared when they set
--   their own. While true the API only answers the session, the company check and the password change.
-- * Departments are the org-scoped roles. roles.is_owner_role marks the hidden role sign-up gives the company owner;
--   it is not listed as a department. Existing companies keep all their roles as departments (none is flagged).
--   Active department names are unique per company, ignoring case and outer spaces.
-- * user_departments: a user belongs to one or more departments; users.role_id stays the primary (first) one.
--   Backfilled from users.role_id.
-- * password_reset_codes: "forgot password" codes. Only a SHA-256 hash is stored; one unused code per user.

ALTER TABLE users ADD COLUMN must_change_password boolean NOT NULL DEFAULT false;
ALTER TABLE roles ADD COLUMN is_owner_role boolean NOT NULL DEFAULT false;
CREATE UNIQUE INDEX uq_roles_department_name ON roles (org_id, lower(btrim(name))) WHERE active AND NOT is_owner_role;

CREATE TABLE user_departments (
  org_id     uuid NOT NULL,
  user_id    uuid NOT NULL,
  role_id    uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  created_by uuid,
  CONSTRAINT pk_user_departments PRIMARY KEY (org_id, user_id, role_id),
  CONSTRAINT fk_user_departments_org FOREIGN KEY (org_id) REFERENCES organizations (id),
  CONSTRAINT fk_user_departments_user FOREIGN KEY (org_id, user_id) REFERENCES users (org_id, id),
  CONSTRAINT fk_user_departments_role FOREIGN KEY (org_id, role_id) REFERENCES roles (org_id, id)
);
SELECT fleet_add_actor_fks('user_departments', false);
CREATE INDEX ix_user_departments_role ON user_departments (org_id, role_id);

CREATE TABLE password_reset_codes (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id      uuid NOT NULL,
  user_id     uuid NOT NULL,
  code_hash   text NOT NULL,
  expires_at  timestamptz NOT NULL,
  attempts    integer NOT NULL DEFAULT 0,
  consumed_at timestamptz,
  created_at  timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT fk_password_reset_codes_org FOREIGN KEY (org_id) REFERENCES organizations (id),
  CONSTRAINT uq_password_reset_codes_org_id UNIQUE (org_id, id),
  CONSTRAINT fk_password_reset_codes_user FOREIGN KEY (org_id, user_id) REFERENCES users (org_id, id),
  CONSTRAINT ck_password_reset_codes_hash CHECK (code_hash ~ '^[0-9a-f]{64}$'),
  CONSTRAINT ck_password_reset_codes_attempts CHECK (attempts >= 0)
);
-- One unused code per user: issuing a new code marks the previous one consumed first.
CREATE UNIQUE INDEX uq_password_reset_codes_active ON password_reset_codes (org_id, user_id) WHERE consumed_at IS NULL;
CREATE INDEX ix_password_reset_codes_user_created ON password_reset_codes (org_id, user_id, created_at);

-- Same tenant isolation and runtime grants as every other business table (migration 0010).
ALTER TABLE user_departments ENABLE ROW LEVEL SECURITY;
ALTER TABLE user_departments FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON user_departments
  USING (org_id = nullif(current_setting('app.org_id', true), '')::uuid)
  WITH CHECK (org_id = nullif(current_setting('app.org_id', true), '')::uuid);
REVOKE ALL ON user_departments FROM fleet_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON user_departments TO fleet_app;

ALTER TABLE password_reset_codes ENABLE ROW LEVEL SECURITY;
ALTER TABLE password_reset_codes FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON password_reset_codes
  USING (org_id = nullif(current_setting('app.org_id', true), '')::uuid)
  WITH CHECK (org_id = nullif(current_setting('app.org_id', true), '')::uuid);
REVOKE ALL ON password_reset_codes FROM fleet_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON password_reset_codes TO fleet_app;

-- Every existing user is a member of their current role. The new table was just created with FORCE on, and users is
-- read with FORCE off, inside the migration's transaction (as in 0022-0024).
ALTER TABLE users NO FORCE ROW LEVEL SECURITY;
ALTER TABLE user_departments NO FORCE ROW LEVEL SECURITY;
INSERT INTO user_departments (org_id, user_id, role_id, created_at)
SELECT org_id, id, role_id, created_at FROM users;
ALTER TABLE user_departments FORCE ROW LEVEL SECURITY;
ALTER TABLE users FORCE ROW LEVEL SECURITY;

SELECT fleet_create_fk_indexes();
