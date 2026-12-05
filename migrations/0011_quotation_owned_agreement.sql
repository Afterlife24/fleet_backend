-- 0011: the hire agreement belongs to its quotation and carries the quotation number.
-- * Every quotation gets a blank Draft agreement when it is created, so the agreement details may be empty
--   while it is an unsent Draft. They are required before it is sent or used (ck_hire_agreements_complete).
-- * agreement_no equals the quotation number. Unique among live (non-Cancelled) agreements only.
-- * Changing the customer of a quotation whose agreement is still an unused Draft carries the customer over
--   (ON UPDATE CASCADE). The server blocks the change once the agreement is sent or has LPOs/bookings/invoices.
-- * Planner bookings linked to an agreement use the quotation number as their reference (QT-..., QT...-2, ...).

ALTER TABLE hire_agreements
  ALTER COLUMN equipment_name DROP NOT NULL,
  ALTER COLUMN equipment_model DROP NOT NULL,
  ALTER COLUMN serial_number DROP NOT NULL,
  ALTER COLUMN delivery_location DROP NOT NULL,
  ALTER COLUMN hire_start_date DROP NOT NULL,
  ALTER COLUMN hire_end_date DROP NOT NULL,
  ALTER COLUMN monthly_rental DROP NOT NULL,
  ALTER COLUMN transportation_charges DROP NOT NULL,
  ALTER COLUMN subtotal DROP NOT NULL,
  ALTER COLUMN vat_amount DROP NOT NULL,
  ALTER COLUMN total_amount DROP NOT NULL,
  ALTER COLUMN payment_terms DROP NOT NULL,
  ALTER COLUMN payment_method DROP NOT NULL;

ALTER TABLE hire_agreements ADD CONSTRAINT ck_hire_agreements_complete CHECK (
  (status = 'Draft' AND sent_at IS NULL AND received_at IS NULL)
  OR (equipment_name IS NOT NULL AND equipment_model IS NOT NULL AND serial_number IS NOT NULL
      AND delivery_location IS NOT NULL AND hire_start_date IS NOT NULL AND hire_end_date IS NOT NULL
      AND monthly_rental IS NOT NULL AND transportation_charges IS NOT NULL AND subtotal IS NOT NULL
      AND vat_amount IS NOT NULL AND total_amount IS NOT NULL AND payment_terms IS NOT NULL
      AND payment_method IS NOT NULL)
);

ALTER TABLE hire_agreements DROP CONSTRAINT uq_hire_agreements_no;
CREATE UNIQUE INDEX uq_hire_agreements_no ON hire_agreements (org_id, agreement_no) WHERE status <> 'Cancelled';

ALTER TABLE hire_agreements DROP CONSTRAINT fk_hire_agreements_quotation_customer;
ALTER TABLE hire_agreements ADD CONSTRAINT fk_hire_agreements_quotation_customer
  FOREIGN KEY (org_id, quotation_id, customer_id) REFERENCES quotations (org_id, id, customer_id) ON UPDATE CASCADE;
