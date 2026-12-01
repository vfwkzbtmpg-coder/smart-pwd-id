-- ============================================================
-- 016 — Guarantee admins can mirror approve/reject onto profiles
-- ============================================================
--
-- PROBLEM
--   When an administrator approves or rejects an application, the
--   decision is written to pwd_applications AND mirrored onto the
--   holder's profiles row (application_status, id_number,
--   valid_until, qr_token). The public verify RPC reads from
--   profiles, so without that mirror a "Rejected" holder can still
--   verify and an "Approved" one cannot.
--
--   On the static (GitHub Pages) build there is no Express server,
--   so the admin console mirrors the decision through the in-browser
--   API shim, which uses the administrator's own Supabase session
--   — NOT the service role. That means RLS applies. If no policy
--   lets an admin UPDATE another user's profile row, the UPDATE
--   silently affects zero rows and the decision never reaches verification.
--
-- FIX
--   Recreate the role helper (in case 003 was skipped) and add an
--   explicit admin UPDATE policy on public.profiles. Idempotent: safe to
--   run more than once.
-- ============================================================

-- 1. Role helper (recursion-safe, SECURITY DEFINER).
create or replace function public.current_user_role()
returns text
language sql
stable
security definer
set search_path = public
as $$
  select role from public.profiles where id = auth.uid() limit 1;
$$;

grant execute on function public.current_user_role() to authenticated, anon;

-- 2. Make sure admins can read every profile (the list page needs it).
drop policy if exists "profiles_admin_select" on public.profiles;
create policy "profiles_admin_select"
  on public.profiles for select
  to authenticated
  using (coalesce(public.current_user_role(), '') = 'admin');

-- 3. The actual fix: let an admin UPDATE any profile row so the
--    approve/reject mirror can write application_status,
--    id_number, valid_until and qr_token.
drop policy if exists "profiles_admin_update" on public.profiles;
create policy "profiles_admin_update"
  on public.profiles for update
  to authenticated
  using (coalesce(public.current_user_role(), '') = 'admin')
  with check (coalesce(public.current_user_role(), '') = 'admin');

-- 4. A rejected holder must not keep verifying through a stale
--    QR token — rotation is handled by the shim/server, but make sure
--    the column is writable by admins (covered by #3). No-op note).
-- ============================================================
