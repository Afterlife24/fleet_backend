-- 0027: deleting company members.
-- Users are referenced by created_by / updated_by (and other actor) foreign keys everywhere, so a deleted member is a
-- soft delete: deleted_at / deleted_by are set and the row stays for history (display_name is kept).
-- Deleting frees the email and the sign-in subject so the same person can be invited again: normalized_email becomes
-- 'deleted+<id>@deleted.invalid' and auth_subject 'deleted:<id>'. The unique constraints on both stay as they are
-- (plain, not partial), so no live row can ever share an email or subject with another live row, and the identity
-- resolver (which matches auth_subject and ACTIVE status) can never find a deleted user.
-- The check constraint pins that shape: a deleted user is INACTIVE, never the owner, and has the freed email/subject.
-- New nullable columns need no backfill; every existing row has deleted_at NULL and satisfies the check.
ALTER TABLE users ADD COLUMN deleted_at timestamptz;
ALTER TABLE users ADD COLUMN deleted_by uuid;
ALTER TABLE users ADD CONSTRAINT fk_users_deleted_by FOREIGN KEY (org_id, deleted_by) REFERENCES users (org_id, id);
ALTER TABLE users ADD CONSTRAINT ck_users_deleted CHECK (
  (deleted_at IS NULL AND deleted_by IS NULL)
  OR (
    deleted_at IS NOT NULL
    AND status = 'INACTIVE'
    AND NOT is_owner
    AND normalized_email = 'deleted+' || id::text || '@deleted.invalid'
    AND auth_subject = 'deleted:' || id::text
  )
);
SELECT fleet_create_fk_indexes();
