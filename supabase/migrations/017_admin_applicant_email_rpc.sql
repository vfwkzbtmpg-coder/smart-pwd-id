-- Allow signed-in administrators to look up one applicant email without
-- exposing auth.users or making email addresses publicly readable.
create or replace function public.admin_get_applicant_email(p_user_id uuid)
returns text
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_email text;
begin
  if auth.uid() is null or not exists (
    select 1
      from public.profiles as p
     where p.id = auth.uid()
       and p.role = 'admin'
  ) then
    raise exception 'Administrator access required'
      using errcode = '42501';
  end if;

  select u.email
    into v_email
    from auth.users as u
   where u.id = p_user_id;

  return v_email;
end;
$$;

revoke all on function public.admin_get_applicant_email(uuid)
  from public, anon, authenticated;
grant execute on function public.admin_get_applicant_email(uuid)
  to authenticated;
