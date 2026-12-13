-- 0019: an agreement may be cancelled before it is filled in.
-- Every quotation starts with a blank Draft agreement (migration 0011). The API deliberately lets a Draft or Cancelled
-- agreement skip the "must be complete" check, so the trash button on the Quotation / Hire Agreement tab (PATCH
-- status = 'Cancelled') works on a blank draft. But ck_hire_agreements_complete only allowed an incomplete row while the
-- status was 'Draft', so that cancel failed in the database and the API answered 500. 'Cancelled' joins 'Draft' here.
-- Unchanged: an incomplete agreement still cannot be Active or Completed, and nothing incomplete can be sent or received.
ALTER TABLE hire_agreements DROP CONSTRAINT ck_hire_agreements_complete;
ALTER TABLE hire_agreements ADD CONSTRAINT ck_hire_agreements_complete CHECK (
  (status IN ('Draft', 'Cancelled') AND sent_at IS NULL AND received_at IS NULL)
  OR (equipment_name IS NOT NULL AND equipment_model IS NOT NULL AND serial_number IS NOT NULL
      AND delivery_location IS NOT NULL AND hire_start_date IS NOT NULL AND hire_end_date IS NOT NULL
      AND monthly_rental IS NOT NULL AND transportation_charges IS NOT NULL AND subtotal IS NOT NULL
      AND vat_amount IS NOT NULL AND total_amount IS NOT NULL AND payment_terms IS NOT NULL
      AND payment_method IS NOT NULL)
);
