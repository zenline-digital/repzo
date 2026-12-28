-- India plans paid by direct UPI: the member pays the owner's own UPI ID, sends the 12-digit reference,
-- and an admin approves it by hand. Adds to what is there. Existing plans, codes and members are not changed.
begin;

-- 1. Let the subscriptions table hold the India plans and say which currency an amount is in.
--    amount_fils keeps its name. For India rows it holds paise.
alter table public.subscriptions add column if not exists currency text not null default 'AED';
alter table public.subscriptions drop constraint if exists subscriptions_plan_check;
alter table public.subscriptions add constraint subscriptions_plan_check
  check (plan = any (array['code_free_1y','paid_1y','admin_grant','in_launch','in_yearly','in_monthly','in_trial']));
create unique index if not exists subscriptions_one_trial_idx on public.subscriptions (member_id) where plan = 'in_trial';
create unique index if not exists subscriptions_upi_ref_idx on public.subscriptions (payment_ref) where source = 'upi';

-- 2. The settings an admin fills in on the admin page. With no UPI ID, nobody sees the rupee plans.
create table if not exists public.india_settings (
  id          integer primary key default 1 check (id = 1),
  upi_id      text,
  payee_name  text,
  monthly_on  boolean not null default false,
  updated_at  timestamptz not null default now()
);
insert into public.india_settings (id) values (1) on conflict do nothing;

-- 3. One row for each payment a member starts. It stays when the member is deleted, without the member,
--    so that a used reference can't be used again.
create table if not exists public.india_upi_payments (
  id           uuid primary key default gen_random_uuid(),
  member_id    uuid references public.members(id) on delete set null,
  plan         text not null check (plan in ('in_launch','in_yearly','in_monthly')),
  months       integer not null check (months between 1 and 12),
  amount_paise integer not null check (amount_paise > 0),
  pay_to       text not null,                   -- the UPI ID the member was shown
  payee_name   text not null,
  note         text not null unique,            -- the payment note, for example RZ7K4PMX
  ref          text check (ref ~ '^[0-9]{12}$'),
  status       text not null default 'started' check (status in ('started','waiting','approved','rejected')),
  tries        integer not null default 0,
  created_at   timestamptz not null default now(),
  sent_at      timestamptz,
  reviewed_at  timestamptz,
  expires_at   timestamptz
);
create index if not exists india_upi_member_idx on public.india_upi_payments (member_id, created_at desc);
-- A reference that waits or was approved can't be sent again, by anyone.
create unique index if not exists india_upi_ref_idx on public.india_upi_payments (ref) where status in ('waiting','approved');
-- One payment at a time waits for each member.
create unique index if not exists india_upi_waiting_idx on public.india_upi_payments (member_id) where status = 'waiting';

-- 4. Members read their own payments, and members in India read the UPI ID. Admins read all. Only the server functions write.
alter table public.india_settings enable row level security;
alter table public.india_upi_payments enable row level security;
revoke all on public.india_settings, public.india_upi_payments from anon, authenticated;
grant select on public.india_settings, public.india_upi_payments to authenticated;
grant all on public.india_settings, public.india_upi_payments to service_role;
drop policy if exists "india members and admins read settings" on public.india_settings;
create policy "india members and admins read settings" on public.india_settings for select
  using (is_admin() or exists (select 1 from public.members m where m.id = auth.uid() and m.country = 'IN'));
drop policy if exists "members read own upi payments" on public.india_upi_payments;
create policy "members read own upi payments" on public.india_upi_payments for select using (auth.uid() = member_id);
drop policy if exists "admins read upi payments" on public.india_upi_payments;
create policy "admins read upi payments" on public.india_upi_payments for select using (is_admin());

-- 5. Approve: mark the payment and open the plan in one step. Free or paid days that are left are kept.
create or replace function public.india_upi_approve(p_id uuid, p_admin text) returns jsonb
language plpgsql security definer set search_path = public as $$
declare p india_upi_payments; from_at timestamptz; to_at timestamptz;
begin
  select * into p from india_upi_payments where id = p_id for update;
  if not found or p.ref is null then return jsonb_build_object('error', 'Payment not found.'); end if;
  if p.status not in ('waiting','rejected') then return jsonb_build_object('error', 'This payment was already approved.'); end if;
  if p.member_id is null then return jsonb_build_object('error', 'This member deleted the account.'); end if;
  perform pg_advisory_xact_lock(hashtextextended(p.member_id::text, 0));
  select greatest(now(), max(expires_at)) into from_at from subscriptions
    where member_id = p.member_id and plan like 'in\_%' and expires_at > now();
  from_at := coalesce(from_at, now());
  to_at := from_at + make_interval(months => p.months);
  update india_upi_payments set status = 'approved', reviewed_at = now(), expires_at = to_at where id = p_id;
  -- A payment that was approved, taken back and approved again has its row already.
  delete from subscriptions where source = 'upi' and payment_ref = p.ref and expires_at <= now();
  insert into subscriptions (member_id, plan, source, starts_at, expires_at, amount_fils, currency, payment_ref)
    values (p.member_id, p.plan, 'upi', now(), to_at, p.amount_paise, 'INR', p.ref);
  insert into admin_audit_log (admin_name, action, member_id, detail)
    values (p_admin, 'upi_approve', p.member_id, p.plan || ', ref ' || p.ref);
  return jsonb_build_object('ok', true, 'member_id', p.member_id, 'expires_at', to_at);
exception when unique_violation then
  return jsonb_build_object('error', 'This reference is already used for another payment.');
end $$;

-- 6. Reject a payment that waits, or take back one that was approved by mistake.
create or replace function public.india_upi_reject(p_id uuid, p_admin text) returns jsonb
language plpgsql security definer set search_path = public as $$
declare p india_upi_payments;
begin
  select * into p from india_upi_payments where id = p_id for update;
  if not found or p.status not in ('waiting','approved') then return jsonb_build_object('error', 'Payment not found.'); end if;
  if p.status = 'approved' then
    update subscriptions set expires_at = now() where source = 'upi' and payment_ref = p.ref and expires_at > now();
  end if;
  update india_upi_payments set status = 'rejected', reviewed_at = now(), expires_at = null where id = p_id;
  insert into admin_audit_log (admin_name, action, member_id, detail)
    values (p_admin, case when p.status = 'approved' then 'upi_take_back' else 'upi_reject' end, p.member_id, p.plan || ', ref ' || p.ref);
  return jsonb_build_object('ok', true, 'member_id', p.member_id, 'was', p.status);
end $$;

-- 7. The 7 free days: once for each member and mobile number, and only before any other plan.
create or replace function public.india_trial(p_member uuid) returns jsonb
language plpgsql security definer set search_path = public as $$
declare ph text;
begin
  select regexp_replace(phone, '[^0-9+]', '', 'g') into ph from members where id = p_member;
  if ph is null then return jsonb_build_object('error', 'Add your mobile number first.'); end if;
  perform pg_advisory_xact_lock(hashtextextended(ph, 0));
  if exists (select 1 from subscriptions s join members m on m.id = s.member_id
             where (s.member_id = p_member) or (s.plan = 'in_trial' and regexp_replace(m.phone, '[^0-9+]', '', 'g') = ph)) then
    return jsonb_build_object('error', 'The free days are for new members and were used already.');
  end if;
  insert into subscriptions (member_id, plan, source, expires_at, amount_fils, currency)
    values (p_member, 'in_trial', 'trial', now() + interval '7 days', 0, 'INR');
  return jsonb_build_object('ok', true);
end $$;

revoke all on function public.india_upi_approve(uuid, text), public.india_upi_reject(uuid, text), public.india_trial(uuid) from public, anon, authenticated;
grant execute on function public.india_upi_approve(uuid, text), public.india_upi_reject(uuid, text), public.india_trial(uuid) to service_role;

commit;
