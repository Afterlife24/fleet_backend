-- 0015: files whose malware scan was skipped on purpose.
-- A PDF that the app itself builds in the browser (for example the Delivery Note PDF) is stored as Clean without a scan,
-- because the production scanner is not integrated yet. Such a file is marked here so that it can be attached only as the
-- generated PDF of a document. Signed copies, LPO files, machine documents and photos still need a real scan.
ALTER TABLE files ADD COLUMN scan_skipped boolean NOT NULL DEFAULT false;
ALTER TABLE files ADD CONSTRAINT ck_files_scan_skipped CHECK (NOT scan_skipped OR scan_status = 'Clean');