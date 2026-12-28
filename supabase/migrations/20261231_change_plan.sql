-- Change plan: remembers the plan that a member has chosen to go to, and keeps the first-year offer to once.
-- Adds two columns, one trigger and a stricter plan_offers. No member row changes.
begin;

alter table public.stripe_subscriptions add column if not exists next_change jsonb;                        -- {plan, first, renew, at}: starts when the paid time ends
alter table public.stripe_subscriptions add column if not exists had_yearly boolean not null default false; -- was on Yearly after the free days

create or replace function public.keep_had_yearly() returns trigger
language plpgsql set search_path = public as $$
begin
  new.had_yearly := new.had_yearly or (new.plan = 'ae_yearly' and new.status <> 'trialing')
    or (tg_op = 'UPDATE' and (old.had_yearly or (old.plan = 'ae_yearly' and old.status <> 'trialing')));
  return new;
end $$;
drop trigger if exists stripe_subscriptions_had_yearly on public.stripe_subscriptions;
create trigger stripe_subscriptions_had_yearly before insert or update on public.stripe_subscriptions
  for each row execute function public.keep_had_yearly();
revoke all on function public.keep_had_yearly() from public, anon, authenticated;

create or replace function public.plan_offers(p_member uuid) returns jsonb
language sql stable security definer set search_path = public as $$
  with me as (select id, nullif(regexp_replace(coalesce(phone, ''), '[^0-9+]', '', 'g'), '') ph from members where id = p_member),
  same as (select m.id from members m, me where m.id = me.id or regexp_replace(coalesce(m.phone, ''), '[^0-9+]', '', 'g') = me.ph)
  select jsonb_build_object(
    'trial', not exists (select 1 from subscriptions where member_id = p_member)
         and not exists (select 1 from stripe_subscriptions s join same on same.id = s.member_id)
         and not exists (select 1 from auth.users u join used_trials t on t.email_code = public.email_code(u.email) where u.id = p_member),
    'offer', not exists (select 1 from stripe_subscriptions s join same on same.id = s.member_id
         where s.plan = 'ae_yearly' or s.had_yearly or (s.member_id <> p_member and s.next_change->>'plan' = 'ae_yearly')));
$$;

commit;
