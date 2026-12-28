-- India plans (rupees, UPI AutoPay through Razorpay).
-- Adds to what is there. Existing plans, codes and members are not changed.
begin;

-- 1. Let the subscriptions table hold the India plans and say which currency an amount is in.
--    amount_fils keeps its name. For India rows it holds paise.
alter table public.subscriptions
  add column if not exists currency text not null default 'AED';
alter table public.subscriptions drop constraint if exists subscriptions_plan_check;
alter table public.subscriptions add constraint subscriptions_plan_check
  check (plan = any (array['code_free_1y','paid_1y','admin_grant','in_launch','in_yearly','in_monthly']));

-- 2. One row for each Razorpay subscription.
create table if not exists public.india_subscriptions (
  id             text primary key,                -- Razorpay subscription id
  member_id      uuid not null references public.members(id) on delete cascade,
  plan           text not null check (plan in ('in_launch','in_yearly','in_monthly')),
  status         text not null default 'created',  -- as Razorpay names it
  today_paise    integer not null,                 -- charged on the first day (0 in a free trial)
  renew_paise    integer not null,                 -- charged at each renewal
  first_renewal  timestamptz,                      -- end of the free days or of the first 3 months
  paid_until     timestamptz,                      -- access already paid for, or free
  next_charge_at timestamptz,
  cancelled      boolean not null default false,   -- the member asked to stop
  created_at     timestamptz not null default now(),
  updated_at     timestamptz not null default now()
);
create index if not exists india_subscriptions_member_idx
  on public.india_subscriptions (member_id, created_at desc);

-- One access row for each Razorpay subscription, so a repeated message cannot add a second one.
create unique index if not exists subscriptions_razorpay_ref_idx
  on public.subscriptions (payment_ref) where source = 'razorpay';

-- 3. Members can read their own row and admins can read all. Only the server functions write.
alter table public.india_subscriptions enable row level security;
revoke all on public.india_subscriptions from anon, authenticated;
grant select on public.india_subscriptions to authenticated;
grant all on public.india_subscriptions to service_role;
drop policy if exists "members read own india subscriptions" on public.india_subscriptions;
create policy "members read own india subscriptions" on public.india_subscriptions
  for select using (auth.uid() = member_id);
drop policy if exists "admins read india subscriptions" on public.india_subscriptions;
create policy "admins read india subscriptions" on public.india_subscriptions
  for select using (is_admin());

commit;
