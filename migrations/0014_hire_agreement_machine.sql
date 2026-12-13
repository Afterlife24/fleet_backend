-- 0014: the hire agreement records which fleet (machine) it is for.
-- Set when a quotation is created with a fleet and hire dates (CRM New quotation). The delivery note flow reads the
-- quotation's fleet from here. Nullable: existing agreements and blank Drafts have no fleet yet.
ALTER TABLE hire_agreements ADD COLUMN machine_id uuid;
ALTER TABLE hire_agreements
  ADD CONSTRAINT fk_hire_agreements_machine FOREIGN KEY (org_id, machine_id) REFERENCES machines (org_id, id);
CREATE INDEX ix_hire_agreements_machine ON hire_agreements (org_id, machine_id) WHERE machine_id IS NOT NULL;
