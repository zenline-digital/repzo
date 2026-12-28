// Shared by the card plan functions: plans, Stripe calls, access dates and mail.
// Secret needed: STRIPE_SECRET_KEY (already there for the one-year plan).
export const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Max-Age': '7200', // the browser asks once, not before every call
};
export const json = (b: unknown, status = 200) =>
  new Response(JSON.stringify(b), { status, headers: { ...cors, 'Content-Type': 'application/json' } });

// Amounts are in fils and include the card fee. Keep them the same as AE_PLANS in index.html.
export const PLANS = {
  ae_monthly: { name: 'Repzo monthly', amount: 1500, first: 1500, trial: false, interval: 'month', count: 1, every: 'every month' },
  ae_quarter: { name: 'Repzo 3 months', amount: 3500, first: 3500, trial: true, interval: 'month', count: 3, every: 'every 3 months' },
  ae_yearly: { name: 'Repzo yearly', amount: 9900, first: 5000, trial: true, interval: 'year', count: 1, every: 'every year' }, // first: the New Year offer
} as const;
export type PlanKey = keyof typeof PLANS;
export const OFFER_END = Date.parse('2027-01-31T23:59:59+04:00'); // the first-year price is for plans started by then
export const TRIAL_DAYS = 3; // for the plans with trial: true. Monthly is paid on the day
export const SITE = 'https://repzo.thethugfit.com';
const PRODUCT = 'repzo-membership';
const DAY = 864e5;
export const aed = (fils: number) => 'AED ' + (fils % 100 ? (fils / 100).toFixed(2) : String(fils / 100));
export const day = (t: string | number | Date) => new Date(t).toLocaleDateString('en-GB', { timeZone: 'Asia/Dubai', day: 'numeric', month: 'long', year: 'numeric' });

export class StripeError extends Error { constructor(public status: number, public code: string, msg: string) { super(msg); } }
/** body: POST. null with method DELETE: cancel. Otherwise GET. The version is fixed, so an account upgrade changes nothing here. */
// deno-lint-ignore no-explicit-any
export async function stripe(path: string, body?: Record<string, string> | null, method?: string): Promise<any> {
  const key = Deno.env.get('STRIPE_SECRET_KEY'); if (!key) throw new Error('not_connected');
  const r = await fetch('https://api.stripe.com/v1/' + path, {
    method: method || (body ? 'POST' : 'GET'),
    headers: { Authorization: 'Bearer ' + key, 'Stripe-Version': '2025-03-31.basil', 'Content-Type': 'application/x-www-form-urlencoded' },
    body: body ? new URLSearchParams(body).toString() : undefined,
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new StripeError(r.status, data?.error?.code || '', 'stripe ' + r.status + ' ' + (data?.error?.code || data?.error?.type || ''));
  return data;
}
async function ensure(path: string, id: string, body: Record<string, string>) {
  try { return await stripe(path + '/' + id); } catch (e) {
    if (!(e instanceof StripeError) || e.status !== 404) throw e;
    try { return await stripe(path, { id, ...body }); } catch (e2) {
      if (e2 instanceof StripeError && e2.code === 'resource_already_exists') return await stripe(path + '/' + id);
      throw e2;
    }
  }
}
export const ensureProduct = () => ensure('products', PRODUCT, { name: 'Repzo membership', statement_descriptor: 'REPZO' });
/** The first-year price. It lasts 1 month from the start, so it covers the free days and the first payment, and never the renewal.
 *  "once" would not do: the invoice of AED 0 for the free days could use it up. */
export const offerId = (off: number) => 'repzo-first-year-' + off;
export async function ensureOffer(off: number) {
  const id = offerId(off);
  await ensure('coupons', id, { name: 'New Year offer, first year', amount_off: String(off), currency: 'aed', duration: 'repeating', duration_in_months: '1', 'applies_to[products][0]': PRODUCT });
  return id;
}
export const productId = PRODUCT;

export const LIVE = ['trialing', 'active', 'past_due', 'unpaid', 'paused'];
// deno-lint-ignore no-explicit-any
export function access(sub: any) {
  const it = sub.items?.data?.[0] || {};
  const start = (it.current_period_start ?? sub.current_period_start ?? 0) * 1000;
  const end = (it.current_period_end ?? sub.current_period_end ?? 0) * 1000;
  const trialEnd = (sub.trial_end || 0) * 1000;
  const stop = !!sub.cancel_at_period_end || !!sub.cancel_at || sub.status === 'canceled';
  if (['incomplete', 'incomplete_expired'].includes(sub.status)) return { until: 0, expires: 0, stop, late: false };
  if (sub.status === 'trialing') return { until: trialEnd || end, expires: (trialEnd || end) + (stop ? 0 : DAY), stop, late: false };
  // Stopped at once (an admin, a deleted account, a failed payment, or in Stripe itself): it ends then.
  if (sub.status === 'canceled') {
    const ended = (sub.ended_at || sub.canceled_at || 0) * 1000;
    const t = Math.min(sub.latest_invoice?.status === 'paid' ? end : start, ended || end);
    return { until: t, expires: t, stop, late: false };
  }
  // A new period counts only when its invoice is paid. Until then the last paid or free time is what they have.
  const paid = sub.latest_invoice?.status === 'paid';
  if (paid) return { until: end, expires: end + (stop ? 0 : DAY), stop, late: false };
  // Not paid yet: 1 day after the free days, 7 days after a paid period. Stripe tries the card again in that time.
  const first = !!trialEnd && Math.abs(start - trialEnd) < DAY / 2;
  return { until: start, expires: start + (stop || sub.status === 'unpaid' ? 0 : first ? DAY : 7 * DAY), stop, late: ['past_due', 'unpaid'].includes(sub.status) };
}

/** The plan that starts when the time already paid for ends. Amounts in fils. */
export type Change = { plan: PlanKey; first: number; renew: number; at: string };
export const idOf = (x: unknown) => (typeof x === 'string' ? x : (x as { id?: string } | null)?.id || '');
/** Takes a waiting change back. The plan then goes on as it is, and can be cancelled. */
// deno-lint-ignore no-explicit-any
export async function dropChange(sub: any) {
  const id = idOf(sub.schedule);
  if (id) await stripe('subscription_schedules/' + id + '/release', {});
}

/** Writes down what Stripe says now about one subscription and sets the access to match. Safe to repeat and to run late. */
// deno-lint-ignore no-explicit-any
export async function sync(admin: any, subId: string) {
  const sub = await stripe('subscriptions/' + encodeURIComponent(subId) + '?expand[]=latest_invoice');
  const memberId = String(sub.metadata?.member_id || ''); const plan = String(sub.metadata?.plan || '') as PlanKey;
  // The Stripe account has another shop too. Only a Repzo plan has both.
  if (!/^[0-9a-f-]{36}$/i.test(memberId) || !Object.hasOwn(PLANS, plan)) return null;
  const a = access(sub); const iso = (t: number) => (t ? new Date(t).toISOString() : null);
  const renew = sub.items?.data?.[0]?.price?.unit_amount ?? PLANS[plan].amount;
  const going = ['trialing', 'active', 'past_due'].includes(sub.status) && !a.stop;
  const row: Record<string, unknown> = {
    plan, status: sub.status, cancelled: a.stop, trial_end: iso((sub.trial_end || 0) * 1000), open_until: iso(a.until),
    next_charge_at: going ? iso(a.until) : null,
    next_fils: going ? (sub.status === 'trialing' ? Number(sub.metadata?.first_fils) || renew : renew) : null,
    renew_fils: renew, updated_at: new Date().toISOString(),
  };
  const { data: had, error: e0 } = await admin.from('stripe_subscriptions').select('id,next_change').eq('id', sub.id).maybeSingle();
  if (e0) throw new Error('db: ' + e0.message);
  // A chosen change is over when the new plan has started, or when nothing at Stripe waits for it any more.
  const next = sub.schedule && !a.stop && had?.next_change && had.next_change.plan !== plan ? had.next_change as Change : null;
  row.next_change = next;
  let isNew = false;
  if (!had && a.until) {
    const ins = await admin.from('stripe_subscriptions').insert({ id: sub.id, member_id: memberId, ...row });
    if (ins.error?.code === '23503') return { gone: true, sub, plan, memberId, isNew, next, ...a }; // the member deleted the account
    if (ins.error && ins.error.code !== '23505') throw new Error('db: ' + ins.error.message);
    isNew = !ins.error;
  } else if (had) {
    const up = await admin.from('stripe_subscriptions').update(row).eq('id', sub.id);
    if (up.error) throw new Error('db: ' + up.error.message);
  }
  if (a.expires) {
    const acc = { plan, currency: 'AED', expires_at: iso(a.expires), amount_fils: sub.latest_invoice?.amount_paid || 0 };
    const { data: old, error: e1 } = await admin.from('subscriptions').select('id').eq('source', 'stripe').eq('payment_ref', sub.id).maybeSingle();
    if (e1) throw new Error('db: ' + e1.message);
    const res = old
      ? await admin.from('subscriptions').update(acc).eq('id', old.id)
      : await admin.from('subscriptions').insert({ ...acc, member_id: memberId, source: 'stripe', payment_ref: sub.id });
    if (res.error && res.error.code !== '23505') throw new Error('db: ' + res.error.message);
  }
  return { gone: false, sub, plan, memberId, isNew, next, ...a };
}

/** Stops a member's card plan at once, for a deleted account or an admin who ends it. No refund. Throws when Stripe doesn't confirm. */
// deno-lint-ignore no-explicit-any
export async function stopFor(admin: any, memberId: string) {
  const { data: c, error } = await admin.from('stripe_customers').select('customer_id').eq('member_id', memberId).maybeSingle();
  if (error) {
    if (['42P01', 'PGRST205'].includes(error.code)) return 0; // the card plans are not there yet
    throw new Error('db: ' + error.message);
  }
  if (!c) return 0;
  // Close open payment pages first, so that none of them can start a new plan afterwards.
  for (const s of (await stripe('checkout/sessions?status=open&limit=100&customer=' + c.customer_id)).data) await stripe('checkout/sessions/' + s.id + '/expire', {});
  let n = 0;
  for (const s of (await stripe('subscriptions?status=all&limit=100&customer=' + c.customer_id)).data) {
    if (!LIVE.includes(s.status) || s.metadata?.member_id !== memberId) continue;
    await dropChange(s);
    await stripe('subscriptions/' + s.id, null, 'DELETE'); n++;
  }
  return n;
}

/** Work that the member need not wait for, such as a mail. It still finishes after the answer has gone. */
// deno-lint-ignore no-explicit-any
export async function later(p: Promise<any>) {
  // deno-lint-ignore no-explicit-any
  const rt = (globalThis as any).EdgeRuntime;
  if (rt?.waitUntil) rt.waitUntil(p.catch((e) => console.error('later', String(e)))); else await p;
}

export async function mail(to: string, subject: string, text: string): Promise<boolean> {
  const key = Deno.env.get('RESEND_API_KEY'); if (!key || !to) return false;
  try {
    const r = await fetch('https://api.resend.com/emails', {
      method: 'POST', headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from: 'Repzo <noreply@mail.thethugfit.com>', to: [to], reply_to: 'hello@thugfit.ae', subject, text }),
    });
    if (!r.ok) console.error('mail not sent', r.status);
    return r.ok;
  } catch (e) { console.error('mail not sent', String(e)); return false; }
}
const HOW = `To cancel, open Repzo, go to Account and press Cancel plan: ${SITE}`;
/** Sent once when a plan starts. The card companies ask for this at the start of a free time shorter than 7 days. */
// deno-lint-ignore no-explicit-any
export async function mailStarted(admin: any, r: any) {
  const { data: m } = await admin.from('members').select('email').eq('id', r.memberId).maybeSingle(); const p = PLANS[r.plan as PlanKey];
  const first = Number(r.sub.metadata?.first_fils) || p.amount;
  const later = first !== p.amount ? `After the first year the plan renews at ${aed(p.amount)} ${p.every}.` : `The plan renews at ${aed(p.amount)} ${p.every}.`;
  return r.sub.status === 'trialing'
    ? mail(m?.email || '', `Your ${TRIAL_DAYS} free days in Repzo have started`, `Your free days end on ${day(r.until)}. We then take ${aed(first)} from your card, unless you cancel before that day.\n\n${later} Payments are taken automatically until you cancel.\n\n${HOW}`)
    : mail(m?.email || '', 'Your Repzo plan is open', `Thank you. We received your payment, and your plan is open until ${day(r.until)}.\n\n${later} Payments are taken automatically until you cancel.\n\n${HOW}`);
}
