-- 0024: who picked up a collection note and how. QR_SCAN: someone with collection access scanned the QR printed on the
-- collection note at the customer site. MANUAL: someone pressed "Mark Picked Up". Both do the same thing (note Picked Up,
-- machine Transport on the way back); these columns only record who and which way.
ALTER TABLE collection_notes ADD COLUMN picked_up_by uuid;
ALTER TABLE collection_notes ADD COLUMN pickup_method text;
-- Every pickup so far was "Mark Picked Up" (it was the only way). The table forces row-level security even for its owner
-- (0010), so the backfill runs with FORCE off, inside the migration's transaction, and FORCE is turned back on straight after.
ALTER TABLE collection_notes NO FORCE ROW LEVEL SECURITY;
UPDATE collection_notes SET pickup_method = 'MANUAL' WHERE picked_up_at IS NOT NULL;
ALTER TABLE collection_notes FORCE ROW LEVEL SECURITY;
ALTER TABLE collection_notes
  ADD CONSTRAINT fk_collection_notes_picked_up_by FOREIGN KEY (org_id, picked_up_by) REFERENCES users (org_id, id),
  ADD CONSTRAINT ck_collection_notes_pickup_method CHECK (
    (picked_up_at IS NULL AND pickup_method IS NULL)
    OR (picked_up_at IS NOT NULL AND pickup_method IN ('QR_SCAN', 'MANUAL'))
  );
