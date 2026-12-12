-- 0016: an MQD report is saved as a draft (still editable) until it is completed. Completing it locks it:
-- the server then refuses edits and new photos. Existing reports stay drafts.
ALTER TABLE mqd_reports
  ADD COLUMN completed_at timestamptz,
  ADD COLUMN completed_by uuid;
ALTER TABLE mqd_reports
  ADD CONSTRAINT ck_mqd_reports_completed CHECK ((completed_at IS NULL) = (completed_by IS NULL));