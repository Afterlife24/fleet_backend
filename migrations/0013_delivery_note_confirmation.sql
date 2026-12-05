-- 0013: delivery confirmation by QR scan.
-- The Delivery Note PDF carries a QR (company, delivery note, customer code, fleet number). When a Site Supervisor
-- scans it in the app, the time and the supervisor are recorded here. A note is confirmed once.

ALTER TABLE delivery_notes
  ADD COLUMN confirmed_at timestamptz,
  ADD COLUMN confirmed_by uuid;

ALTER TABLE delivery_notes
  ADD CONSTRAINT ck_delivery_notes_confirmed CHECK ((confirmed_at IS NULL) = (confirmed_by IS NULL));
