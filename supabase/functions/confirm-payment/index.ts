// Edge Function: confirm-payment
// Called when the customer returns from Stripe. It checks the payment directly with Stripe,
// so the plan starts even if the webhook has not arrived yet. It also takes in a new card.
import { createClient } from 'jsr:@supabase/supabase-js@2';
import { later, mailStarted, stripe, sync } from '../_shared/stripe.ts';

const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Max-Age': '7200',
};
const json = (b: unknown, status = 200) =>
  new Response(JSON.stringify(b), { status, headers: { ...cors, 'Content-Type': 'application/json' } });

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors });
  try {
    const url = Deno.env.get('SUPABASE_URL')!;
    const anon = Deno.env.get('SUPABASE_ANON_KEY')!;
    const svc = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
    const auth = req.headers.get('Authorization') || '';
    const userClient = createClient(url, anon, { global: { headers: { Authorization: auth } } });
    const body = await req.json().catch(() => ({}));
    const sessionId = String(body.session_id || '');
    if (!/^cs_(test|live)_[A-Za-z0-9]+$/.test(sessionId)) return json({ error: 'Invalid payment reference.' }, 400);

    const key = Deno.env.get('STRIPE_SECRET_KEY');
    if (!key) return json({ error: 'Payment is not connected.' }, 503);
    const [{ data: { user } }, r] = await Promise.all([
      userClient.auth.getUser(),
      fetch('https://api.stripe.com/v1/checkout/sessions/' + sessionId, { headers: { Authorization: 'Bearer ' + key } }),
    ]);
    if (!user) return json({ error: 'Please sign in first.' }, 401);
    const s = await r.json();
    if (!r.ok) return json({ error: 'Could not check the payment. Try again.' }, 502);
    if ((s.client_reference_id || (s.metadata && s.metadata.member_id)) !== user.id) {
      return json({ error: 'This payment belongs to another account.' }, 403);
    }
    const admin = createClient(url, svc);
    if (s.mode === 'subscription') {
      if (s.status !== 'complete' || !s.subscription) return json({ error: 'Payment is not complete yet.' }, 402);
      // Stripe's own message is often here first. Then the plan is already open.
      const [a, b] = await Promise.all([
        admin.from('subscriptions').select('id').eq('member_id', user.id).eq('payment_ref', s.subscription).gt('expires_at', new Date().toISOString()).maybeSingle(),
        admin.from('stripe_subscriptions').select('status').eq('id', s.subscription).maybeSingle(),
      ]);
      if (a.data && b.data) return json({ ok: true, trial: b.data.status === 'trialing' });
      const r = await sync(admin, s.subscription);
      if (!r || r.gone) return json({ error: 'Could not activate. Try again.' }, 500);
      if (r.isNew) await later(mailStarted(admin, r));
      return json({ ok: true, trial: r.sub.status === 'trialing' });
    }
    if (s.mode === 'setup') { // a new card for the running plan
      if (s.status !== 'complete' || !s.setup_intent || !s.metadata?.subscription) return json({ error: 'The card was not saved.' }, 402);
      const card = (await stripe('setup_intents/' + s.setup_intent)).payment_method;
      const sub = await stripe('subscriptions/' + s.metadata.subscription);
      if (!card || sub.metadata?.member_id !== user.id) return json({ error: 'The card was not saved.' }, 402);
      await stripe('subscriptions/' + sub.id, { default_payment_method: card });
      // A plan change that waits keeps its own note of the card.
      if (sub.schedule) {
        try { await stripe('subscription_schedules/' + (sub.schedule.id || sub.schedule), { 'default_settings[default_payment_method]': card }); } catch (e) { console.error('confirm-payment schedule', String(e)); }
      }
      let paid = true;
      // A payment that failed is tried once more now, with the new card.
      if (['past_due', 'unpaid'].includes(sub.status) && sub.latest_invoice) {
        try { await stripe('invoices/' + sub.latest_invoice + '/pay', { payment_method: card }); } catch (e) { paid = false; console.error('confirm-payment pay', String(e)); }
      }
      await sync(admin, sub.id);
      return json({ ok: true, card: true, paid });
    }
    if (s.payment_status !== 'paid') return json({ error: 'Payment is not complete yet.' }, 402);

    const { data: dup } = await admin.from('subscriptions').select('id').eq('payment_ref', s.id).maybeSingle();
    if (!dup) {
      const expires = new Date(); expires.setFullYear(expires.getFullYear() + 1);
      const { error } = await admin.from('subscriptions').insert({
        member_id: user.id, plan: 'paid_1y', source: 'stripe', expires_at: expires.toISOString(),
        amount_fils: s.amount_total || 5310, payment_ref: s.id,
      });
      if (error && error.code !== '23505') return json({ error: 'Could not activate. Try again.' }, 500);
    }
    return json({ ok: true });
  } catch (e) {
    return json({ error: String(e) }, 500);
  }
});
