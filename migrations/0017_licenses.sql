-- 0017: third-party licenses of a fleet (TPC certificates). Each has a TPC ID, an expiry date and the uploaded file
-- (stored through the files pipeline: S3 on AWS, local storage in development). Deactivated, never deleted.
CREATE TABLE licenses (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id        uuid NOT NULL,
  machine_id    uuid NOT NULL,
  tpc_id        text NOT NULL,
  expires_on    date NOT NULL,
  file_id       uuid NOT NULL,
  active        boolean NOT NULL DEFAULT true,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  created_by    uuid,
  updated_by    uuid,
  row_version   bigint NOT NULL DEFAULT 1,
  CONSTRAINT fk_licenses_org FOREIGN KEY (org_id) REFERENCES organizations (id),
  CONSTRAINT uq_licenses_org_id UNIQUE (org_id, id),
  CONSTRAINT fk_licenses_machine FOREIGN KEY (org_id, machine_id) REFERENCES machines (org_id, id),
  CONSTRAINT fk_licenses_file FOREIGN KEY (org_id, file_id) REFERENCES files (org_id, id),
  CONSTRAINT ck_licenses_tpc_id CHECK (char_length(btrim(tpc_id)) BETWEEN 1 AND 100),
  CONSTRAINT ck_licenses_row_version CHECK (row_version >= 1)
);
SELECT fleet_add_actor_fks('licenses');
-- One active license per fleet and TPC ID.
CREATE UNIQUE INDEX uq_licenses_machine_tpc ON licenses (org_id, machine_id, lower(btrim(tpc_id))) WHERE active;
CREATE INDEX ix_licenses_machine ON licenses (org_id, machine_id);
CREATE INDEX ix_licenses_file ON licenses (org_id, file_id);
-- Same tenant isolation and runtime grants as every other business table (migration 0010).
ALTER TABLE licenses ENABLE ROW LEVEL SECURITY;
ALTER TABLE licenses FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON licenses
  USING (org_id = nullif(current_setting('app.org_id', true), '')::uuid)
  WITH CHECK (org_id = nullif(current_setting('app.org_id', true), '')::uuid);
REVOKE ALL ON licenses FROM fleet_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON licenses TO fleet_app;