-- ============================================================
-- 019 - Give the optional "Old ID Upload" its own column
--
-- Until now the form's "Old ID Upload (Optional)" slot was written into
-- id_back_url, which the Admin Console displayed as "ID (Back)". One file was
-- standing in for two different documents, and the Valid ID had no back of
-- its own.
--
-- The Valid ID now has a real (Back) slot, and the previous PWD ID keeps the
-- column below. Both sides -- the application form and the Admin Console's
-- "Uploaded documents" panel -- list the same documents under the same names.
--
-- Existing rows are left untouched: whatever is already in id_back_url stays
-- exactly where it is.
--
-- Idempotent - safe to run more than once.
-- ============================================================

alter table public.pwd_applications
  add column if not exists old_id_url text;

comment on column public.pwd_applications.old_id_url is
  'Previous PWD ID, from the optional "Old ID Upload" slot.';
