-- ============================================================
-- 018 - Fill in Required Documents from a phone camera via QR
--
-- The applicant fills the form on a computer but the documents are usually
-- photos sitting on their phone. The form now shows a QR code; scanning it
-- opens qr-upload.html on the phone, which lets the applicant shoot or pick
-- each required document and push it straight into the form on the computer.
--
-- How the hand-off works
--   * The computer (signed in) generates a random token and calls
--     qr_upload_start, which records the session against its own auth.uid().
--   * The QR code carries the token in the URL. The phone is ANONYMOUS, so it
--     can only reach the two functions granted to anon below.
--   * The phone pushes each document with qr_upload_put. The token is the only
--     credential it holds, and it is scoped to one applicant and 30 minutes.
--   * The computer polls qr_upload_take, which hands back the files and clears
--     them. Files never reach the storage bucket or pwd_applications through
--     this path - they are folded into the normal submit payload, so the
--     application row keeps the same shape it has always had.
--
-- Both tables have RLS enabled and NO policies, so nothing is readable or
-- writable directly with the publishable key. Every path in and out goes
-- through the SECURITY DEFINER functions at the bottom.
--
-- Idempotent - safe to run more than once.
-- ============================================================

create extension if not exists "pgcrypto";

-- ----------------------------------------------------------------
-- 1. One row per QR code that is currently on screen.
-- ----------------------------------------------------------------
create table if not exists public.qr_upload_sessions (
  token      text primary key,
  user_id    uuid not null references auth.users(id) on delete cascade,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  closed_at  timestamptz
);

create index if not exists qr_upload_sessions_user_idx
  on public.qr_upload_sessions (user_id);

-- ----------------------------------------------------------------
-- 2. Documents pushed from a phone, waiting to be collected by the form.
--    One row per document slot; a re-take replaces the previous attempt.
-- ----------------------------------------------------------------
create table if not exists public.qr_upload_files (
  id         uuid primary key default gen_random_uuid(),
  token      text not null references public.qr_upload_sessions(token) on delete cascade,
  slot       text not null,
  file_name  text,
  data_url   text not null,
  created_at timestamptz not null default now()
);

create index if not exists qr_upload_files_token_idx
  on public.qr_upload_files (token);

alter table public.qr_upload_sessions enable row level security;
alter table public.qr_upload_files    enable row level security;

-- Deliberately no policies: see the header note.

-- ----------------------------------------------------------------
-- 3. The computer opens a session. The token is generated in the browser with
--    crypto.getRandomValues, so no secret is invented server-side.
-- ----------------------------------------------------------------
create or replace function public.qr_upload_start(p_token text)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_uid     uuid := auth.uid();
  v_token   text := lower(btrim(coalesce(p_token, '')));
  v_expires timestamptz;
begin
  if v_uid is null then
    return jsonb_build_object('ok', false, 'message', 'Please sign in again.');
  end if;

  if length(v_token) < 32 then
    return jsonb_build_object('ok', false, 'message', 'Could not create an upload code.');
  end if;

  -- Housekeeping: this applicant does not need yesterday's dead sessions.
  delete from public.qr_upload_sessions
   where user_id = v_uid
     and (expires_at < now() or closed_at is not null);

  v_expires := now() + interval '30 minutes';

  insert into public.qr_upload_sessions (token, user_id, expires_at)
  values (v_token, v_uid, v_expires)
  on conflict (token) do update
    set user_id    = excluded.user_id,
        expires_at = excluded.expires_at,
        closed_at  = null;

  return jsonb_build_object('ok', true, 'token', v_token, 'expires_at', v_expires);
end;
$$;

-- ----------------------------------------------------------------
-- 4. The phone pushes one document. Callable without signing in - the token
--    is the credential, and it only ever writes into its own session.
-- ----------------------------------------------------------------
create or replace function public.qr_upload_put(
  p_token     text,
  p_slot      text,
  p_file_name text,
  p_data_url  text
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_token text := lower(btrim(coalesce(p_token, '')));
  v_slot  text := lower(btrim(coalesce(p_slot, '')));
  v_row   public.qr_upload_sessions%rowtype;
begin
  if v_slot not in ('medical-cert', 'valid-id', 'valid-id-back', 'old-id', 'affidavit', 'picture', 'signature') then
    return jsonb_build_object('ok', false, 'message', 'That is not one of the required documents.');
  end if;

  select * into v_row from public.qr_upload_sessions where token = v_token;
  if not found then
    return jsonb_build_object('ok', false, 'message', 'This upload link is not valid. Please scan a fresh QR code.');
  end if;
  if v_row.closed_at is not null or v_row.expires_at < now() then
    return jsonb_build_object('ok', false, 'message', 'This upload link has expired. Please scan a fresh QR code.');
  end if;

  if p_data_url is null or p_data_url not like 'data:%' or length(p_data_url) < 64 then
    return jsonb_build_object('ok', false, 'message', 'That file could not be read. Please try again.');
  end if;

  delete from public.qr_upload_files where token = v_token and slot = v_slot;

  insert into public.qr_upload_files (token, slot, file_name, data_url)
  values (v_token, v_slot, left(coalesce(p_file_name, ''), 200), p_data_url);

  return jsonb_build_object('ok', true, 'slot', v_slot);
end;
$$;

-- ----------------------------------------------------------------
-- 5. The computer collects whatever the phone has sent, then the rows are
--    cleared so a later poll does not apply the same photo twice.
-- ----------------------------------------------------------------
create or replace function public.qr_upload_take(p_token text)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_uid   uuid := auth.uid();
  v_token text := lower(btrim(coalesce(p_token, '')));
  v_row   public.qr_upload_sessions%rowtype;
  v_files jsonb;
begin
  if v_uid is null then
    return jsonb_build_object('ok', false, 'message', 'Please sign in again.');
  end if;

  select * into v_row
    from public.qr_upload_sessions
   where token = v_token and user_id = v_uid;

  if not found then
    return jsonb_build_object('ok', false, 'message', 'Unknown upload session.');
  end if;

  select coalesce(
           jsonb_agg(
             jsonb_build_object(
               'slot',      slot,
               'file_name', file_name,
               'data_url',  data_url
             )
           ),
           '[]'::jsonb
         )
    into v_files
    from public.qr_upload_files
   where token = v_token;

  delete from public.qr_upload_files where token = v_token;

  return jsonb_build_object('ok', true, 'files', v_files);
end;
$$;

-- ----------------------------------------------------------------
-- 6. The computer closes the session (form submitted, QR panel dismissed or
--    timed out). The phone's link stops working immediately.
-- ----------------------------------------------------------------
create or replace function public.qr_upload_close(p_token text)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_uid   uuid := auth.uid();
  v_token text := lower(btrim(coalesce(p_token, '')));
begin
  if v_uid is null then
    return jsonb_build_object('ok', false, 'message', 'Please sign in again.');
  end if;

  update public.qr_upload_sessions
     set closed_at = now()
   where token = v_token and user_id = v_uid;

  delete from public.qr_upload_files where token = v_token;

  return jsonb_build_object('ok', true);
end;
$$;

-- ----------------------------------------------------------------
-- 7. Only the phone's push is reachable without signing in.
-- ----------------------------------------------------------------
revoke all on function public.qr_upload_start(text)                  from public, anon;
revoke all on function public.qr_upload_take(text)                   from public, anon;
revoke all on function public.qr_upload_close(text)                  from public, anon;
revoke all on function public.qr_upload_put(text, text, text, text)  from public;

grant execute on function public.qr_upload_start(text)                 to authenticated;
grant execute on function public.qr_upload_take(text)                  to authenticated;
grant execute on function public.qr_upload_close(text)                 to authenticated;
grant execute on function public.qr_upload_put(text, text, text, text) to anon, authenticated;

-- ----------------------------------------------------------------
-- Done. Nothing here touches profiles, pwd_applications or storage; the
-- documents still travel inside the normal submit payload.
-- ----------------------------------------------------------------
