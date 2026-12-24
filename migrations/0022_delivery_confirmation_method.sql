-- 0022: how a delivery note was marked Delivered. QR_SCAN: the Site Supervisor scanned the QR on the printed note
-- (0013). MANUAL: someone pressed "Mark as delivered" in the Delivery Note screen and confirmed the company and date.
-- Both do the same thing (Delivered, fleet On Hire, quotation Won); this column only records which way it happened.
ALTER TABLE delivery_notes ADD COLUMN confirmation_method text;
-- Every delivery confirmed so far was a QR scan (it was the only way). The table forces row-level security even for its
-- owner (0010), so the backfill runs with FORCE off; the migration's transaction turns it back on before anything else.
ALTER TABLE delivery_notes NO FORCE ROW LEVEL SECURITY;
UPDATE delivery_notes SET confirmation_method = 'QR_SCAN' WHERE confirmed_at IS NOT NULL;
ALTER TABLE delivery_notes FORCE ROW LEVEL SECURITY;
ALTER TABLE delivery_notes
  ADD CONSTRAINT ck_delivery_notes_confirmation_method CHECK (
    (confirmed_at IS NULL AND confirmation_method IS NULL)
    OR (confirmed_at IS NOT NULL AND confirmation_method IN ('QR_SCAN', 'MANUAL'))
  );
