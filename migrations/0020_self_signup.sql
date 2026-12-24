-- 0020: SaaS self sign-up.
-- * The company profile gets a city and a country (both shown on quotations / hire agreements as the lessor).
--   Nullable so existing companies keep working; the app reports them as an incomplete profile.
-- * fleet_create_organization: the runtime role (fleet_app) has no INSERT on organizations (least privilege).
--   Sign-up creates the company through this one function, which only works inside the transaction whose
--   tenant context is the new company's id. Everything else (roles, apps, branch, owner) is inserted by the
--   runtime role in the same transaction, under row-level security.

ALTER TABLE organizations
  ADD COLUMN city         text,
  ADD COLUMN country_code char(2);

ALTER TABLE organizations
  ADD CONSTRAINT ck_organizations_country_code CHECK (country_code IS NULL OR country_code ~ '^[A-Z]{2}$');

CREATE FUNCTION fleet_create_organization(
  p_id uuid,
  p_code text,
  p_name text,
  p_trade_license text,
  p_tax_registration_no text,
  p_address text,
  p_city text,
  p_country_code text,
  p_phone text,
  p_email text,
  p_timezone text,
  p_currency_code text,
  p_vat_rate numeric,
  p_gating_rules jsonb
) RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path FROM CURRENT
AS $$
BEGIN
  -- Bound to the caller's transaction: the tenant context must already be the new company.
  IF p_id IS NULL OR nullif(current_setting('app.org_id', true), '') IS DISTINCT FROM p_id::text THEN
    RAISE EXCEPTION 'tenant context does not match the new organization' USING ERRCODE = '42501';
  END IF;
  INSERT INTO organizations (id, code, name, trade_license, tax_registration_no, address, city, country_code, phone, email,
                             timezone, currency_code, vat_rate, gating_rules)
  VALUES (p_id, p_code, p_name, p_trade_license, p_tax_registration_no, p_address, p_city, p_country_code, p_phone, p_email,
          p_timezone, p_currency_code, p_vat_rate, p_gating_rules);
END
$$;

REVOKE ALL ON FUNCTION fleet_create_organization(uuid, text, text, text, text, text, text, text, text, text, text, text, numeric, jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION fleet_create_organization(uuid, text, text, text, text, text, text, text, text, text, text, text, numeric, jsonb) TO fleet_app;
