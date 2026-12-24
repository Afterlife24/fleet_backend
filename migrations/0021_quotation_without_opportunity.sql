-- 0021: quotations no longer have an opportunity name. A quotation is identified by its number and customer, and
-- carries the customer's point of contact (POC: contact_name, contact_phone, email). The API stops reading and writing
-- `opportunity`; the column stays, now optional, so the names of existing quotations are kept (nothing is deleted).
-- A later migration may drop it once nothing needs the old values.
ALTER TABLE quotations ALTER COLUMN opportunity DROP NOT NULL;
COMMENT ON COLUMN quotations.opportunity IS 'Deprecated (0021): no longer written by the API; kept for quotations created before.';
