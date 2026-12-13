-- 0018: every upload is scanned. Migration 0015 added files.scan_skipped for PDFs the app built itself, which were
-- stored Clean without a scan. That shortcut is removed (the scanner is GuardDuty now), so the column and its check go too.
ALTER TABLE files DROP CONSTRAINT ck_files_scan_skipped;
ALTER TABLE files DROP COLUMN scan_skipped;
