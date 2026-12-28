// Edge Function: plan-manage (signed-in members)
// start: Stripe's payment page for a plan that renews. cancel / keep: stop the renewals, or take that back.
// change / unchange: another plan from the end of the paid time, or take that back. payments: what was paid, failed or refunded.
// card: Stripe's page to change the card. ready: nothing for the member, only a warm start.
import { createClient } from 'jsr:@supabase/supabase-js@2';
import { access, aed, type Change, cors, day, dropChange, ensureOffer, ensureProduct, idOf, json, later, LIVE, mail, OFFER_END, offerId, type PlanKey, PLANS, productId, SITE, stripe, StripeError, sync, TRIAL_DAYS } from '../_shared/stripe.ts';

const no = (code: string, error: string, status = 409) => json({ error, code }, status);

/** Whose sign-in this says it is. Only for asking early: getUser decides. */
function tokenMember(auth: string) {
  try {
    const p = auth.replace(/^Bearer\s+/i, '').split('.')[1].replace(/-/g, '+').replace(/_/g, '/');
    const id = String(JSON.parse(atob(p)).sub || '');
    return /^[0-9a-f-]{36}$/i.test(id) ? id : '';
  } catch { return ''; }
}
/** The member's payments, newest first. Only this customer's own. Of the card: the brand and the last four digits. */
async function payments(customer: string) {
  let refunds = true;
  const [inv, ch] = await Promise.all([
    stripe('invoices?limit=100&expand[]=data.payments&customer=' + customer),
    // Needs "Charges and Refunds: Read" on the key. Without it the list still comes, only refunds and cards are missing.
    stripe('charges?limit=100&customer=' + customer).catch((e) => { refunds = false; console.error('plan-manage charges', String(e)); return { data: [] }; }),
  ]);
  // deno-lint-ignore no-explicit-any
  const items = inv.data.filter((i: any) => i.total > 0 && i.status !== 'void').map((i: any) => {
    // deno-lint-ignore no-explicit-any
    const ids = (i.payments?.data || []).map((x: any) => idOf(x.payment?.payment_intent) || idOf(x.payment?.charge)).filter(Boolean);
    // deno-lint-ignore no-explicit-any
    const mine = ch.data.filter((c: any) => ids.includes(idOf(c.payment_intent)) || ids.includes(c.id)); // newest first
    // deno-lint-ignore no-explicit-any
    const c = mine.find((x: any) => x.status === 'succeeded') || mine[0]; const back = c?.amount_refunded || 0;
    return {
      at: new Date((i.status_transitions?.paid_at || i.created) * 1000).toISOString(), fils: i.status === 'paid' ? i.amount_paid : i.total,
      plan: i.parent?.subscription_details?.metadata?.plan || '',
      status: back ? (back >= c.amount ? 'refunded' : 'part') : i.status === 'paid' ? 'paid' : i.status === 'uncollectible' || (i.status === 'open' && i.attempt_count > 0) ? 'failed' : 'pending',
      back, card: c?.payment_method_details?.card ? { brand: c.payment_method_details.card.brand, last4: c.payment_method_details.card.last4 } : null,
    };
  });
  return { items, refunds };
}
let awake = 0;
// deno-lint-ignore no-explicit-any
async function wake(admin: any) {
  if (Date.now() - awake < 40000) return;
  awake = Date.now();
  const o = Object.values(PLANS).find((p) => p.first < p.amount);
  await Promise.allSettled([ensureProduct(), o && Date.now() <= OFFER_END ? ensureOffer(o.amount - o.first) : null, admin.from('stripe_customers').select('member_id').limit(1)]);
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors });
  try {
    const url = Deno.env.get('SUPABASE_URL')!;
    if (!Deno.env.get('STRIPE_SECRET_KEY')) return no('closed', 'Online payment is not connected yet. Please try again later.', 503);
    const body = await req.json().catch(() => ({}));
    const auth = req.headers.get('Authorization') || '';
    const admin = createClient(url, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!);
    // The pay page calls this when it opens, so that the button finds everything awake. It reads and changes nothing about the member.
    if (body.action === 'ready') { await wake(admin); return json({ ok: true }); }

    // Everything that can be asked at the same time is. The rows are used only when the sign-in is confirmed for that same member.
    const asked = tokenMember(auth); const start = body.action === 'start';
    if (!asked) return json({ error: 'Please sign in first.' }, 401);
    const [who, kn, mem, act, off] = await Promise.all([
      createClient(url, Deno.env.get('SUPABASE_ANON_KEY')!, { global: { headers: { Authorization: auth } } }).auth.getUser(),
      admin.from('stripe_customers').select('customer_id').eq('member_id', asked).maybeSingle(),
      start ? admin.from('members').select('country,phone,status').eq('id', asked).maybeSingle() : null,
      start ? admin.from('subscriptions').select('id').eq('member_id', asked).gt('expires_at', new Date().toISOString()).limit(1) : null,
      start ? admin.rpc('plan_offers', { p_member: asked }) : null,
    ]);
    const user = who.data.user;
    if (!user || user.id !== asked) return json({ error: 'Please sign in first.' }, 401);
    if (kn.error) return no('again', 'Something went wrong. Please try again.', 500);
    let customer = kn.data?.customer_id as string | undefined;
    // Stripe is asked, not our table, so a message that is late can't lead to a second plan.
    // deno-lint-ignore no-explicit-any
    const [subs, open]: any[][] = customer ? await Promise.all([
      stripe('subscriptions?status=all&limit=100&expand[]=data.latest_invoice&customer=' + customer).then((r) => r.data),
      start ? stripe('checkout/sessions?status=open&limit=100&customer=' + customer).then((r) => r.data) : [],
    ]) : [[], []];
    const live = subs.find((s) => LIVE.includes(s.status) && s.metadata?.member_id === user.id);

    if (body.action === 'start') {
      const plan = String(body.plan || '') as PlanKey;
      if (!Object.hasOwn(PLANS, plan)) return no('plan', 'Choose a plan.', 400);
      const p = PLANS[plan];
      const m = mem?.data;
      if (!m || m.status === 'suspended') return no('again', 'Something went wrong. Please try again.', 403);
      if (m.country === 'IN' && /^\+91\d{10}$/.test(String(m.phone || '').replace(/[\s-]/g, ''))) return no('india', 'India has its own plans. Please reload the page.', 403);
      const get = off?.data;
      if (act?.error || off?.error || !get) return no('again', 'Something went wrong. Please try again.', 500);
      if (live) { await sync(admin, live.id); return no(live.status === 'past_due' || live.status === 'unpaid' ? 'late' : 'active', live.status === 'past_due' || live.status === 'unpaid' ? 'Your last payment did not go through. Please update your card.' : 'You already have an active subscription.'); }
      if (act?.data?.length) return no('active', 'You already have an active subscription.');
      const trial = get.trial && p.trial ? TRIAL_DAYS : 0; const first = get.offer && Date.now() <= OFFER_END ? p.first : p.amount;
      // Never charge other than what their screen said.
      if (Number(body.trial) !== trial || Number(body.first) !== first || Number(body.renew) !== p.amount) return no('price', 'The price has changed. Please reload the page and look again.');

      if (!customer) {
        customer = (await stripe('customers', { email: user.email || '', 'metadata[member_id]': user.id })).id as string;
        const ins = await admin.from('stripe_customers').insert({ member_id: user.id, customer_id: customer });
        if (ins.error?.code === '23505') customer = (await admin.from('stripe_customers').select('customer_id').eq('member_id', user.id).maybeSingle()).data?.customer_id;
        else if (ins.error) return no('again', 'Something went wrong. Please try again.', 500);
      }
      const form: Record<string, string> = {
        mode: 'subscription', customer: customer!, client_reference_id: user.id, 'metadata[member_id]': user.id,
        'payment_method_types[0]': 'card', payment_method_collection: 'always', // Apple Pay and Google Pay come with "card"
        'line_items[0][quantity]': '1', 'line_items[0][price_data][currency]': 'aed', 'line_items[0][price_data][product]': productId,
        'line_items[0][price_data][unit_amount]': String(p.amount), 'line_items[0][price_data][recurring][interval]': p.interval,
        'line_items[0][price_data][recurring][interval_count]': String(p.count),
        'subscription_data[metadata][member_id]': user.id, 'subscription_data[metadata][plan]': plan, 'subscription_data[metadata][first_fils]': String(first),
        'subscription_data[description]': p.name,
        'custom_text[submit][message]': (trial ? `${trial} days free, then ${aed(first)} on ${day(Date.now() + trial * 864e5)}. ` : `${aed(first)} today. `) + `Renews at ${aed(p.amount)} ${p.every} until you cancel in Repzo, under Account.`,
        success_url: SITE + '/?paid=1&session_id={CHECKOUT_SESSION_ID}', cancel_url: SITE + '/?paid=0',
        expires_at: String(Math.floor(Date.now() / 1000) + 3600),
      };
      if (trial) form['subscription_data[trial_period_days]'] = String(trial);
      if (first < p.amount) form['discounts[0][coupon]'] = offerId(p.amount - first);
      const make = async () => {
        try { return await stripe('checkout/sessions', form); } catch (e) {
          if (!(e instanceof StripeError) || e.status !== 400) throw e;
          await ensureProduct(); if (first < p.amount) await ensureOffer(p.amount - first); // only the very first time
          return await stripe('checkout/sessions', form);
        }
      };
      // One open payment page for each member, so two tabs can't start two plans. The address is given out only when the older ones are closed.
      const [made, ...closed] = await Promise.allSettled([make(), ...open.map((o) => stripe('checkout/sessions/' + o.id + '/expire', {}))]);
      const stuck = closed.find((c) => c.status === 'rejected') as PromiseRejectedResult | undefined;
      if (stuck && made.status === 'fulfilled') await stripe('checkout/sessions/' + made.value.id + '/expire', {});
      if (stuck) throw stuck.reason;
      if (made.status === 'rejected') throw made.reason;
      const s = made.value;
      return s.url ? json({ url: s.url }) : no('again', 'Payment could not start. Please try again.', 500);
    }

    if (body.action === 'payments') return json(customer ? await payments(customer) : { items: [], refunds: true });

    if (!live) return no('none', 'There is no running plan to change.', 404);
    if (body.action === 'cancel') {
      const late = ['past_due', 'unpaid'].includes(live.status);
      // A plan with a failed payment stops at once, so Stripe doesn't try the card again. Free days end at once too, and are not given again.
      // A paid plan stays open to the end of the paid time.
      const free = live.status === 'trialing';
      await dropChange(live); // nothing may start after a cancelled plan
      if (late || free) await stripe('subscriptions/' + live.id, null, 'DELETE');
      else await stripe('subscriptions/' + live.id, { cancel_at_period_end: 'true' });
      const r = await sync(admin, live.id);
      await later(mail(user.email || '', 'Your Repzo plan is cancelled', free ? 'Your plan is cancelled and your free days have ended. Nothing was charged. You can start a paid plan at any time in Repzo.' : late ? 'Your plan is cancelled. We will not take any more payments.' : `Your plan is cancelled. We will not take any more payments. You can use Repzo until ${day(r?.until || access(live).until)}.`));
      return json({ ok: true });
    }
    if (body.action === 'keep') {
      await stripe('subscriptions/' + live.id, { cancel_at_period_end: 'false' });
      await sync(admin, live.id);
      return json({ ok: true });
    }
    if (body.action === 'unchange') {
      await dropChange(live);
      const r = await sync(admin, live.id);
      if (live.schedule && r) await later(mail(user.email || '', 'Your Repzo plan stays as it is', `The change is taken back. ${PLANS[r.plan].name} goes on, and renews on ${day(r.until)}.`));
      return json({ ok: true });
    }
    if (body.action === 'change') {
      const plan = String(body.plan || '') as PlanKey;
      if (!Object.hasOwn(PLANS, plan)) return no('plan', 'Choose a plan.', 400);
      const p = PLANS[plan]; const it = live.items?.data?.[0]; const free = live.status === 'trialing';
      if (['past_due', 'unpaid'].includes(live.status)) return no('late', 'Your last payment did not go through. Please update your card.');
      if (live.cancel_at_period_end || live.cancel_at) return no('cancelled', 'Your plan is cancelled. Press Keep my plan first, then change it.');
      if (live.metadata?.plan === plan) return no('same', 'You already have this plan.');
      if (free && !p.trial) return no('nofree', 'Monthly has no free days. To take it now, cancel your plan first, then choose Monthly.');
      const at = (free ? live.trial_end : it?.current_period_end) * 1000; // when the free or paid time ends
      // The payment for this period is still on its way, or the next one is about to be taken.
      if (!['trialing', 'active'].includes(live.status) || (!free && live.latest_invoice?.status !== 'paid') || !(at > Date.now() + 36e5)) return no('wait', 'Your payment is being taken now. Please try again in 2 hours.');
      const { data: get, error } = await admin.rpc('plan_offers', { p_member: user.id });
      if (error || !get) return no('again', 'Something went wrong. Please try again.', 500);
      const first = get.offer && Date.now() <= OFFER_END ? p.first : p.amount;
      // Never charge another amount, or on another day, than their screen said.
      if (Number(body.first) !== first || Number(body.renew) !== p.amount || Math.abs(Date.parse(String(body.at)) - at) > 6e4) return no('price', 'The price has changed. Please reload the page and look again.');
      await Promise.all([ensureProduct(), first < p.amount ? ensureOffer(p.amount - first) : null]);
      const item = (at: string) => ({ [at + '[quantity]']: '1', [at + '[price_data][currency]']: 'aed', [at + '[price_data][product]']: productId, [at + '[price_data][unit_amount]']: String(p.amount), [at + '[price_data][recurring][interval]']: p.interval, [at + '[price_data][recurring][interval_count]']: String(p.count) });
      const notes = (at: string) => ({ [at + '[member_id]']: user.id, [at + '[plan]']: plan, [at + '[first_fils]']: String(first) });
      await dropChange(live);
      if (free) {
        // Same free days, same last day, another plan after them.
        await stripe('subscriptions/' + live.id, { 'items[0][id]': it.id, ...item('items[0]'), ...notes('metadata'), description: p.name, trial_end: String(live.trial_end), proration_behavior: 'none', ...(first < p.amount ? { 'discounts[0][coupon]': offerId(p.amount - first) } : { discounts: '' }) });
        await sync(admin, live.id);
      } else {
        const sched = await stripe('subscription_schedules', { from_subscription: live.id });
        const end = Math.round(at / 1000);
        const now = 'phases[0][items][0]'; const pr = it.price;
        const set = (cur: Record<string, string>) => stripe('subscription_schedules/' + sched.id, {
            end_behavior: 'release', proration_behavior: 'none',
            ...cur, [now + '[quantity]']: '1', 'phases[0][start_date]': String(sched.phases[0].start_date), 'phases[0][end_date]': String(end), 'phases[0][proration_behavior]': 'none',
            // The new plan starts a new period of its own. Two days later Stripe lets go of the schedule, and the plan renews like any other.
            ...item('phases[1][items][0]'), ...notes('phases[1][metadata]'), 'phases[1][description]': p.name, 'phases[1][start_date]': String(end), 'phases[1][end_date]': String(end + 2 * 86400),
            'phases[1][billing_cycle_anchor]': 'phase_start', 'phases[1][proration_behavior]': 'none', ...(first < p.amount ? { 'phases[1][discounts][0][coupon]': offerId(p.amount - first) } : { 'phases[1][discounts]': '' }),
          });
        try {
          try { await set({ [now + '[price]']: pr.id }); } catch (e) {
            // The payment page makes its price for one use. If Stripe won't take it again here, the same price is written out. Nothing is charged for that.
            if (!(e instanceof StripeError) || e.status !== 400) throw e;
            await set({ [now + '[price_data][currency]']: 'aed', [now + '[price_data][product]']: productId, [now + '[price_data][unit_amount]']: String(pr.unit_amount), [now + '[price_data][recurring][interval]']: pr.recurring.interval, [now + '[price_data][recurring][interval_count]']: String(pr.recurring.interval_count) });
          }
          const next: Change = { plan, first, renew: p.amount, at: new Date(at).toISOString() };
          const up = await admin.from('stripe_subscriptions').update({ next_change: next }).eq('id', live.id);
          if (up.error) throw new Error('db: ' + up.error.message);
        } catch (e) { await stripe('subscription_schedules/' + sched.id + '/release', {}); throw e; } // all of it or nothing
      }
      const was = PLANS[live.metadata.plan as PlanKey].name;
      await later(mail(user.email || '', 'Your Repzo plan will change', `You chose ${p.name}. ${free ? 'Your free days stay the same and end' : was + ' stays open until ' + day(at) + ', and the new plan starts'} on ${day(at)}. We then take ${aed(first)} from your card. ${first !== p.amount ? 'After the first year the plan' : 'The plan'} renews at ${aed(p.amount)} ${p.every} until you cancel. Nothing is taken today.\n\nTo take this back or to cancel, open Repzo and go to Account before that day: ${SITE}`));
      return json({ ok: true });
    }
    if (body.action === 'card') {
      const s = await stripe('checkout/sessions', {
        mode: 'setup', customer: customer!, currency: 'aed', client_reference_id: user.id, 'payment_method_types[0]': 'card', 'metadata[member_id]': user.id,
        'metadata[subscription]': live.id, success_url: SITE + '/?paid=card&session_id={CHECKOUT_SESSION_ID}', cancel_url: SITE + '/?paid=0',
      });
      return json({ url: s.url });
    }
    return json({ error: 'Unknown action.' }, 400);
  } catch (e) {
    console.error('plan-manage', String(e));
    return json({ error: 'Something went wrong. Please try again.' }, 500);
  }
});
