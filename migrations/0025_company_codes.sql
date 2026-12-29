-- 0025: sequential company codes and the company code on every user.
-- * A company code is the first three letters of the company name (A-Z only, upper case, padded with X) plus a global
--   running number of at least four digits: "XYZ Rentals" -> XYZ-0001, "Autonomiq" -> AUT-0002. Never random.
-- * organizations.code_number holds the running number. A new company gets the next number from the BEFORE INSERT trigger
--   below (insert the row with code NULL). The trigger takes a transaction-level advisory lock and uses max + 1, so two
--   sign-ups never get the same number and a rolled-back sign-up leaves no gap.
-- * Existing companies are renumbered in created_at order.
-- * users.org_code repeats the company code on each user; the foreign key (org_id, org_code) -> organizations (id, code)
--   keeps it equal to the company's code (ON UPDATE CASCADE). A BEFORE INSERT trigger fills it when an insert leaves it out.

CREATE FUNCTION fleet_company_code(p_name text, p_number integer)
RETURNS text
LANGUAGE sql
IMMUTABLE
AS $$
  SELECT rpad(left(regexp_replace(upper(coalesce(p_name, '')), '[^A-Z]', '', 'g'), 3), 3, 'X')
         || '-'
         || CASE WHEN p_number < 10000 THEN lpad(p_number::text, 4, '0') ELSE p_number::text END
$$;

ALTER TABLE organizations ADD COLUMN code_number integer;
ALTER TABLE organizations
  ADD CONSTRAINT uq_organizations_code_number UNIQUE (code_number),
  ADD CONSTRAINT ck_organizations_code_number CHECK (code_number IS NULL OR code_number >= 1),
  ADD CONSTRAINT uq_organizations_id_code UNIQUE (id, code);

-- organizations and users force row-level security even for their owner (0010), so the backfill runs with FORCE off,
-- inside the migration's transaction, and FORCE is turned back on straight after.
ALTER TABLE organizations NO FORCE ROW LEVEL SECURITY;
ALTER TABLE users NO FORCE ROW LEVEL SECURITY;
-- Old codes first get a temporary value so no new code can collide with an old one during the renumbering.
UPDATE organizations SET code = 'renumber-' || id::text;
UPDATE organizations o
   SET code_number = r.n, code = fleet_company_code(o.name, r.n)
  FROM (SELECT id, (row_number() OVER (ORDER BY created_at, id))::integer AS n FROM organizations) r
 WHERE r.id = o.id;
ALTER TABLE users ADD COLUMN org_code text;
UPDATE users u SET org_code = o.code FROM organizations o WHERE o.id = u.org_id;
ALTER TABLE users FORCE ROW LEVEL SECURITY;
ALTER TABLE organizations FORCE ROW LEVEL SECURITY;

ALTER TABLE users ALTER COLUMN org_code SET NOT NULL;
ALTER TABLE users
  ADD CONSTRAINT fk_users_org_code FOREIGN KEY (org_id, org_code) REFERENCES organizations (id, code) ON UPDATE CASCADE;
CREATE INDEX ix_users_org_code ON users (org_id, org_code);

-- Next company number. SECURITY DEFINER: runs as the table owner, whose identity_resolver_read policy (0010) lets it see
-- every company's number. The runtime role cannot insert organizations directly; it goes through fleet_create_organization.
CREATE FUNCTION fleet_assign_organization_code()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path FROM CURRENT
AS $$
DECLARE
  n integer;
BEGIN
  IF NEW.code IS NULL THEN
    PERFORM pg_advisory_xact_lock(hashtext('fleet_organization_code'));
    SELECT coalesce(max(code_number), 0) + 1 INTO n FROM organizations;
    NEW.code_number := n;
    NEW.code := fleet_company_code(NEW.name, n);
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER trg_organizations_assign_code BEFORE INSERT ON organizations
  FOR EACH ROW EXECUTE FUNCTION fleet_assign_organization_code();

-- Fills users.org_code from the user's company (inserts run inside that company's tenant context).
CREATE FUNCTION fleet_users_fill_org_code()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF NEW.org_code IS NULL THEN
    SELECT o.code INTO NEW.org_code FROM organizations o WHERE o.id = NEW.org_id;
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER trg_users_fill_org_code BEFORE INSERT ON users
  FOR EACH ROW EXECUTE FUNCTION fleet_users_fill_org_code();

-- Sign-up no longer passes a code: the trigger assigns the next one, and the function returns it.
DROP FUNCTION fleet_create_organization(uuid, text, text, text, text, text, text, text, text, text, text, text, numeric, jsonb);
CREATE FUNCTION fleet_create_organization(
  p_id uuid,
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
) RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path FROM CURRENT
AS $$
DECLARE
  v_code text;
BEGIN
  -- Bound to the caller's transaction: the tenant context must already be the new company.
  IF p_id IS NULL OR nullif(current_setting('app.org_id', true), '') IS DISTINCT FROM p_id::text THEN
    RAISE EXCEPTION 'tenant context does not match the new organization' USING ERRCODE = '42501';
  END IF;
  INSERT INTO organizations (id, name, trade_license, tax_registration_no, address, city, country_code, phone, email,
                             timezone, currency_code, vat_rate, gating_rules)
  VALUES (p_id, p_name, p_trade_license, p_tax_registration_no, p_address, p_city, p_country_code, p_phone, p_email,
          p_timezone, p_currency_code, p_vat_rate, p_gating_rules)
  RETURNING code INTO v_code;
  RETURN v_code;
END
$$;
REVOKE ALL ON FUNCTION fleet_create_organization(uuid, text, text, text, text, text, text, text, text, text, text, numeric, jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION fleet_create_organization(uuid, text, text, text, text, text, text, text, text, text, text, numeric, jsonb) TO fleet_app;

-- Unauthenticated password reset: finds an active company by its code (case-insensitive) before any tenant context
-- exists, like identity_resolver does for a sign-in subject. Returns nothing for an unknown or inactive company.
CREATE FUNCTION fleet_organization_by_code(p_code text)
RETURNS TABLE (org_id uuid, org_name text, org_code text)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT o.id, o.name, o.code
    FROM organizations o
   WHERE o.code = upper(btrim(p_code))
     AND o.status = 'ACTIVE'
$$;
REVOKE ALL ON FUNCTION fleet_organization_by_code(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION fleet_organization_by_code(text) TO fleet_app;
