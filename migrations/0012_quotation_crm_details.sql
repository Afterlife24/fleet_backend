-- 0012: CRM opportunity details on the quotation (adapted from the Odoo CRM opportunity form).
-- Probability, priority, the customer's contact person, expected closing date, lead source, referral and tags.
-- All optional; existing quotations keep working unchanged.

ALTER TABLE quotations
  ADD COLUMN probability      smallint,
  ADD COLUMN priority         smallint NOT NULL DEFAULT 0,
  ADD COLUMN contact_name     text,
  ADD COLUMN contact_phone    text,
  ADD COLUMN expected_closing date,
  ADD COLUMN source           text,
  ADD COLUMN referred_by      text,
  ADD COLUMN tags             text[] NOT NULL DEFAULT '{}';

ALTER TABLE quotations
  ADD CONSTRAINT ck_quotations_probability CHECK (probability IS NULL OR probability BETWEEN 0 AND 100),
  ADD CONSTRAINT ck_quotations_priority CHECK (priority BETWEEN 0 AND 3),
  ADD CONSTRAINT ck_quotations_source CHECK (source IS NULL OR source IN (
    'Website', 'Referral', 'Phone', 'Email', 'Walk-in', 'Tender portal', 'Repeat customer', 'Other')),
  ADD CONSTRAINT ck_quotations_tags CHECK (cardinality(tags) <= 20);
