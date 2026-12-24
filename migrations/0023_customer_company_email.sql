-- 0023: a customer has two emails. company_email is the company's own email (required for new customers, printed as the
-- hirer email on hire agreements and invoices); email stays the point-of-contact (POC) email, the default POC email of
-- new quotations. Existing customers get their current email as the company email, so none is left without one.
ALTER TABLE customers ADD COLUMN company_email text;
-- The table forces row-level security even for its owner (0010), so the backfill runs with FORCE off, inside the
-- migration's transaction, and FORCE is turned back on straight after.
ALTER TABLE customers NO FORCE ROW LEVEL SECURITY;
UPDATE customers SET company_email = email WHERE company_email IS NULL AND email IS NOT NULL;
ALTER TABLE customers FORCE ROW LEVEL SECURITY;
ALTER TABLE customers
  ADD CONSTRAINT ck_customers_company_email CHECK (company_email IS NULL OR char_length(company_email) BETWEEN 3 AND 254);
