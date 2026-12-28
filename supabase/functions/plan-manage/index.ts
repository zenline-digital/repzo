// Edge Function: plan-manage (signed-in members)
// start: Stripe's payment page for a plan that renews. cancel / keep: stop the renewals, or take that back.
// card: Stripe's page to change the card.
import { createClient } from 'jsr:@supabase/supabase-js@2';
import { access, aed, cors, day, ensureOffer, ensureProduct, json, LIVE, mail, OFFER_END, type PlanKey, PLANS, productId, SITE, stripe, sync, TRIAL_DAYS } from '../_shared/stripe.ts';

const no = (code: string, error: string, status = 409) => json({ error, code }, status);

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors });
  try {
    const url = Deno.env.get('SUPABASE_URL')!;
    const user = (await createClient(url, Deno.env.get('SUPABASE_ANON_KEY')!, {
      global: { headers: { Authorization: req.headers.get('Authorization') || '' } },
    }).auth.getUser()).data.user;
    if (!user) return json({ error: 'Please sign in first.' }, 401);
    if (!Deno.env.get('STRIPE_SECRET_KEY')) return no('closed', 'Online payment is not connected yet. Please try again later.', 503);
    const body = await req.json().catch(() => ({}));
    const admin = createClient(url, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!);
    const { data: known, error: e0 } = await admin.from('stripe_customers').select('customer_id').eq('member_id', user.id).maybeSingle();
    if (e0) return no('again', 'Something went wrong. Please try again.', 500);
    let customer = known?.customer_id as string | undefined;
    // Stripe is asked, not our table, so a message that is late can't lead to a second plan.
    // deno-lint-ignore no-explicit-any
    const subs: any[] = customer ? (await stripe('subscriptions?status=all&limit=100&expand[]=data.latest_invoice&customer=' + customer)).data : [];
    const live = subs.find((s) => LIVE.includes(s.status) && s.metadata?.member_id === user.id);

    if (body.action === 'start') {
      const plan = String(body.plan || '') as PlanKey;
      if (!Object.hasOwn(PLANS, plan)) return no('plan', 'Choose a plan.', 400);
      const p = PLANS[plan];
      const { data: m } = await admin.from('members').select('country,phone,status').eq('id', user.id).maybeSingle();
      if (!m || m.status === 'suspended') return no('again', 'Something went wrong. Please try again.', 403);
      if (m.country === 'IN' && /^\+91\d{10}$/.test(String(m.phone || '').replace(/[\s-]/g, ''))) return no('india', 'India has its own plans. Please reload the page.', 403);
      const { data: act, error: e1 } = await admin.from('subscriptions').select('id').eq('member_id', user.id).gt('expires_at', new Date().toISOString()).limit(1);
      const { data: get, error: e2 } = await admin.rpc('plan_offers', { p_member: user.id });
      if (e1 || e2 || !get) return no('again', 'Something went wrong. Please try again.', 500);
      if (live) { await sync(admin, live.id); return no(live.status === 'past_due' || live.status === 'unpaid' ? 'late' : 'active', live.status === 'past_due' || live.status === 'unpaid' ? 'Your last payment did not go through. Please update your card.' : 'You already have an active subscription.'); }
      if (act?.length) return no('active', 'You already have an active subscription.');
      const trial = get.trial && p.trial ? TRIAL_DAYS : 0; const first = get.offer && Date.now() <= OFFER_END ? p.first : p.amount;
      // Never charge other than what their screen said.
      if (Number(body.trial) !== trial || Number(body.first) !== first || Number(body.renew) !== p.amount) return no('price', 'The price has changed. Please reload the page and look again.');

      if (!customer) {
        customer = (await stripe('customers', { email: user.email || '', 'metadata[member_id]': user.id })).id as string;
        const ins = await admin.from('stripe_customers').insert({ member_id: user.id, customer_id: customer });
        if (ins.error?.code === '23505') customer = (await admin.from('stripe_customers').select('customer_id').eq('member_id', user.id).maybeSingle()).data?.customer_id;
        else if (ins.error) return no('again', 'Something went wrong. Please try again.', 500);
      }
      // One open payment page for each member, so two tabs can't start two plans.
      for (const s of (await stripe('checkout/sessions?status=open&limit=100&customer=' + customer)).data) await stripe('checkout/sessions/' + s.id + '/expire', {});
      await ensureProduct();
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
      if (first < p.amount) form['discounts[0][coupon]'] = await ensureOffer(p.amount - first);
      const s = await stripe('checkout/sessions', form);
      return s.url ? json({ url: s.url }) : no('again', 'Payment could not start. Please try again.', 500);
    }

    if (!live) return no('none', 'There is no running plan to change.', 404);
    if (body.action === 'cancel') {
      const late = ['past_due', 'unpaid'].includes(live.status);
      // A plan with a failed payment stops at once, so Stripe doesn't try the card again. Free days end at once too, and are not given again.
      // A paid plan stays open to the end of the paid time.
      const free = live.status === 'trialing';
      if (late || free) await stripe('subscriptions/' + live.id, null, 'DELETE');
      else await stripe('subscriptions/' + live.id, { cancel_at_period_end: 'true' });
      const r = await sync(admin, live.id);
      await mail(user.email || '', 'Your Repzo plan is cancelled', free ? 'Your plan is cancelled and your free days have ended. Nothing was charged. You can start a paid plan at any time in Repzo.' : late ? 'Your plan is cancelled. We will not take any more payments.' : `Your plan is cancelled. We will not take any more payments. You can use Repzo until ${day(r?.until || access(live).until)}.`);
      return json({ ok: true });
    }
    if (body.action === 'keep') {
      await stripe('subscriptions/' + live.id, { cancel_at_period_end: 'false' });
      await sync(admin, live.id);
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
