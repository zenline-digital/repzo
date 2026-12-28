-- One free trial for each email address, also after the account is deleted.
-- Kept: a one-way code (SHA-256) of the address in lower case. No email, name, member or date.
begin;

create table if not exists public.used_trials (email_code text primary key);
alter table public.used_trials enable row level security;           -- no policy: only the functions below use it
revoke all on public.used_trials from anon, authenticated;

create or replace function public.email_code(p_email text) returns text
language sql immutable set search_path = pg_catalog as $$ select encode(sha256(convert_to('repzo:' || lower(btrim(p_email)), 'UTF8')), 'hex'); $$;

-- Written when Stripe says that a plan with free days has started. The address comes from the sign-in, not from the profile.
create or replace function public.keep_used_trial() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  insert into used_trials (email_code) select public.email_code(email) from auth.users where id = new.member_id and email is not null on conflict do nothing;
  return new;
end $$;
drop trigger if exists stripe_subscriptions_used_trial on public.stripe_subscriptions;
create trigger stripe_subscriptions_used_trial after insert on public.stripe_subscriptions
  for each row when (new.trial_end is not null) execute function public.keep_used_trial();
insert into public.used_trials (email_code)
  select distinct public.email_code(u.email) from public.stripe_subscriptions s join auth.users u on u.id = s.member_id
  where s.trial_end is not null and u.email is not null on conflict do nothing;

create or replace function public.plan_offers(p_member uuid) returns jsonb
language sql stable security definer set search_path = public as $$
  with me as (select id, nullif(regexp_replace(coalesce(phone, ''), '[^0-9+]', '', 'g'), '') ph from members where id = p_member),
  same as (select m.id from members m, me where m.id = me.id or regexp_replace(coalesce(m.phone, ''), '[^0-9+]', '', 'g') = me.ph)
  select jsonb_build_object(
    'trial', not exists (select 1 from subscriptions where member_id = p_member)
         and not exists (select 1 from stripe_subscriptions s join same on same.id = s.member_id)
         and not exists (select 1 from auth.users u join used_trials t on t.email_code = public.email_code(u.email) where u.id = p_member),
    'offer', not exists (select 1 from stripe_subscriptions s join same on same.id = s.member_id where s.plan = 'ae_yearly'));
$$;
revoke all on function public.email_code(text), public.keep_used_trial() from public, anon, authenticated;

commit;
