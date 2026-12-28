// Shared by the India payment functions: plans, Razorpay calls and access dates.
// Secrets needed: RAZORPAY_KEY_ID, RAZORPAY_KEY_SECRET, RAZORPAY_WEBHOOK_SECRET,
// RAZORPAY_PLAN_MONTHLY (₹199 every month) and RAZORPAY_PLAN_YEARLY (₹999 every year).

export const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
};
export const json = (b: unknown, status = 200) =>
  new Response(JSON.stringify(b), { status, headers: { ...cors, 'Content-Type': 'application/json' } });

export type PlanKey = 'in_launch' | 'in_yearly' | 'in_monthly';

// Amounts are in paise. Keep them the same as IN_PLANS in index.html.
export const PLANS = {
  // ₹299 today covers 3 months, then ₹199 a month. New members only.
  in_launch: { env: 'RAZORPAY_PLAN_MONTHLY', renew: 19900, upfront: 29900, freeDays: 0, firstMonths: 3, cycles: 120, once: true },
  // 7 days free for a new member, then the full price.
  in_yearly: { env: 'RAZORPAY_PLAN_YEARLY', renew: 99900, upfront: 0, freeDays: 7, firstMonths: 0, cycles: 10, once: false },
  in_monthly: { env: 'RAZORPAY_PLAN_MONTHLY', renew: 19900, upfront: 0, freeDays: 7, firstMonths: 0, cycles: 120, once: false },
} as const;

export function addMonths(d: Date, n: number): Date {
  const r = new Date(d); const day = r.getUTCDate();
  r.setUTCDate(1); r.setUTCMonth(r.getUTCMonth() + n);
  const last = new Date(Date.UTC(r.getUTCFullYear(), r.getUTCMonth() + 1, 0)).getUTCDate();
  r.setUTCDate(Math.min(day, last));
  return r;
}

/** What this member pays today and when the first renewal is. Null: the plan is not open to them. */
export function terms(plan: PlanKey, isNew: boolean, now = new Date()) {
  const p = PLANS[plan];
  if (p.once && !isNew) return null;
  if (p.upfront) return { today: p.upfront, renew: p.renew, start: addMonths(now, p.firstMonths) };
  if (isNew) return { today: 0, renew: p.renew, start: new Date(now.getTime() + p.freeDays * 864e5) };
  return { today: p.renew, renew: p.renew, start: null as Date | null };
}

export async function hmacHex(secret: string, text: string): Promise<string> {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(text));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, '0')).join('');
}
export function same(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let d = 0; for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}

export async function razorpay(path: string, body?: unknown) {
  const id = Deno.env.get('RAZORPAY_KEY_ID'); const secret = Deno.env.get('RAZORPAY_KEY_SECRET');
  if (!id || !secret) throw new Error('not_connected');
  const r = await fetch('https://api.razorpay.com/v1/' + path, {
    method: body ? 'POST' : 'GET',
    headers: { Authorization: 'Basic ' + btoa(id + ':' + secret), 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error('razorpay_' + r.status + ': ' + (data?.error?.description || 'no detail'));
  return data;
}

export const LIVE = ['authenticated', 'active', 'pending'];
const iso = (t: number | null | undefined) => (t ? new Date(t * 1000).toISOString() : null);
const DAY = 864e5;

/**
 * Writes down what Razorpay says now about one subscription, and sets the member's access to match.
 * It works from the state and not from the message, so repeated or late messages do no harm.
 */
// deno-lint-ignore no-explicit-any
export async function sync(admin: any, sub: any) {
  const { data: row, error } = await admin.from('india_subscriptions').select('*').eq('id', sub.id).maybeSingle();
  if (error) throw new Error('db: ' + error.message);
  if (!row) return null; // not one of ours

  const was = row.paid_until ? new Date(row.paid_until).getTime() : 0;
  let until = was;
  // Approved: the free days or the first 3 months run until the first renewal.
  if (sub.status !== 'created' && sub.status !== 'expired' && row.first_renewal && (LIVE.includes(sub.status) || was)) {
    until = Math.max(until, new Date(row.first_renewal).getTime());
  }
  // Charged: paid until the end of the current period.
  if (sub.status === 'active' && sub.paid_count > 0 && sub.current_end) until = Math.max(until, sub.current_end * 1000);

  const cancelled = row.cancelled || sub.status === 'cancelled';
  const up = await admin.from('india_subscriptions').update({
    status: sub.status, paid_until: until ? new Date(until).toISOString() : null,
    next_charge_at: LIVE.includes(sub.status) && !cancelled ? iso(sub.charge_at) || row.first_renewal : null,
    cancelled, updated_at: new Date().toISOString(),
  }).eq('id', sub.id);
  if (up.error) throw new Error('db: ' + up.error.message);
  if (!until) return { status: sub.status, active: false };

  // A renewal can arrive some hours late, and Razorpay retries a failed one for 3 days.
  // Access stays on during that time, so a paying member is not locked out.
  const grace = cancelled ? 0 : sub.status === 'pending' ? 4 * DAY : LIVE.includes(sub.status) ? DAY : 0;
  const access = {
    expires_at: new Date(until + grace).toISOString(), plan: row.plan, currency: 'INR',
    amount_fils: sub.paid_count > 0 ? row.renew_paise : row.today_paise,
  };
  const { data: old, error: e1 } = await admin.from('subscriptions').select('id').eq('source', 'razorpay').eq('payment_ref', sub.id).maybeSingle();
  if (e1) throw new Error('db: ' + e1.message);
  const res = old
    ? await admin.from('subscriptions').update(access).eq('id', old.id)
    : await admin.from('subscriptions').insert({ ...access, member_id: row.member_id, source: 'razorpay', payment_ref: sub.id });
  // 23505: the browser and the webhook arrived together and the other one added the row.
  if (res.error && res.error.code !== '23505') throw new Error('db: ' + res.error.message);
  return { status: sub.status, active: until + grace > Date.now() };
}

/** Stops the renewals of a member. What they have paid for stays open until it ends. */
// deno-lint-ignore no-explicit-any
export async function cancelFor(admin: any, memberId: string) {
  const { data: rows, error } = await admin.from('india_subscriptions').select('id').eq('member_id', memberId)
    .in('status', [...LIVE, 'paused', 'halted']);
  if (error) {
    if (error.code === '42P01' || error.code === 'PGRST205') return 0; // the India table is not there yet
    throw new Error('db: ' + error.message);
  }
  let n = 0;
  for (const r of rows || []) {
    let sub = await razorpay('subscriptions/' + r.id);
    // Cancelled at once at Razorpay, because it refuses "at the end of the period" before the first renewal
    // and in the last one. Access stays as it was, because it comes from paid_until.
    if ([...LIVE, 'paused', 'halted'].includes(sub.status)) sub = await razorpay('subscriptions/' + r.id + '/cancel', { cancel_at_cycle_end: false });
    const u = await admin.from('india_subscriptions').update({ cancelled: true }).eq('id', r.id);
    if (u.error) throw new Error('db: ' + u.error.message);
    await sync(admin, sub); n++;
  }
  return n;
}
