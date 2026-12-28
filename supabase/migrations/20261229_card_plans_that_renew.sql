-- Card plans that renew by themselves (Stripe subscriptions), for members outside India.
-- Adds to what is there. Members who paid once or used a code keep their row and are never charged again.
begin;

alter table public.subscriptions add column if not exists currency text not null default 'AED';
alter table public.subscriptions drop constraint if exists subscriptions_plan_check;
alter table public.subscriptions add constraint subscriptions_plan_check
  check (plan = any (array['code_free_1y','paid_1y','admin_grant','ae_monthly','ae_quarter','ae_yearly',
                           'in_launch','in_yearly','in_monthly','in_trial']));

-- Which Stripe customer a member is. Only the server functions read it.
create table if not exists public.stripe_customers (
  member_id   uuid primary key references public.members(id) on delete cascade,
  customer_id text not null unique,
  created_at  timestamptz not null default now()
);

-- One row for each Stripe subscription, as Stripe last described it.
create table if not exists public.stripe_subscriptions (
  id              text primary key,
  member_id       uuid not null references public.members(id) on delete cascade,
  plan            text not null check (plan in ('ae_monthly','ae_quarter','ae_yearly')),
  status          text not null,
  cancelled       boolean not null default false,  -- the member asked to stop
  trial_end       timestamptz,
  open_until      timestamptz,                     -- end of the free or paid time, without extra days
  next_charge_at  timestamptz,
  next_fils       integer,                         -- what the next payment takes
  renew_fils      integer not null,                -- the full price of each later payment
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now()
);
create index if not exists stripe_subscriptions_member_idx on public.stripe_subscriptions (member_id, created_at desc);

alter table public.stripe_customers enable row level security;
alter table public.stripe_subscriptions enable row level security;
revoke all on public.stripe_customers, public.stripe_subscriptions from anon, authenticated;
grant select on public.stripe_subscriptions to authenticated;
grant all on public.stripe_customers, public.stripe_subscriptions to service_role;
drop policy if exists "members read own card plans" on public.stripe_subscriptions;
create policy "members read own card plans" on public.stripe_subscriptions for select using (auth.uid() = member_id);
drop policy if exists "admins read card plans" on public.stripe_subscriptions;
create policy "admins read card plans" on public.stripe_subscriptions for select using (is_admin());

-- What a member may still get: the free days (before any other plan, once for each mobile number)
-- and the first-year offer (once for each member and mobile number).
create or replace function public.plan_offers(p_member uuid) returns jsonb
language sql stable security definer set search_path = public as $$
  with me as (select id, nullif(regexp_replace(coalesce(phone, ''), '[^0-9+]', '', 'g'), '') ph from members where id = p_member),
  same as (select m.id from members m, me where m.id = me.id or regexp_replace(coalesce(m.phone, ''), '[^0-9+]', '', 'g') = me.ph)
  select jsonb_build_object(
    'trial', not exists (select 1 from subscriptions where member_id = p_member)
         and not exists (select 1 from stripe_subscriptions s join same on same.id = s.member_id),
    'offer', not exists (select 1 from stripe_subscriptions s join same on same.id = s.member_id where s.plan = 'ae_yearly'));
$$;
-- The app asks this for the signed-in member, so that the screen shows what they really get.
create or replace function public.my_plan_offers() returns jsonb
language sql stable security definer set search_path = public as $$ select public.plan_offers(auth.uid()); $$;
revoke all on function public.plan_offers(uuid), public.my_plan_offers() from public, anon, authenticated;
grant execute on function public.plan_offers(uuid) to service_role;
grant execute on function public.my_plan_offers() to authenticated;

commit;
