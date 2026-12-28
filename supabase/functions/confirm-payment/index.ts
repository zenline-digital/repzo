// Edge Function: confirm-payment
// Called when the customer returns from Stripe. It checks the payment directly with Stripe,
// so the subscription starts even if the webhook has not arrived yet.
// Same as the live version 1, except that a payment already recorded by the webhook counts as done.
import { createClient } from 'jsr:@supabase/supabase-js@2';

const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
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
    const { data: { user } } = await userClient.auth.getUser();
    if (!user) return json({ error: 'Please sign in first.' }, 401);

    const body = await req.json().catch(() => ({}));
    const sessionId = String(body.session_id || '');
    if (!/^cs_(test|live)_[A-Za-z0-9]+$/.test(sessionId)) return json({ error: 'Invalid payment reference.' }, 400);

    const key = Deno.env.get('STRIPE_SECRET_KEY');
    if (!key) return json({ error: 'Payment is not connected.' }, 503);
    const r = await fetch('https://api.stripe.com/v1/checkout/sessions/' + sessionId, {
      headers: { Authorization: 'Bearer ' + key },
    });
    const s = await r.json();
    if (!r.ok) return json({ error: 'Could not check the payment. Try again.' }, 502);
    if (s.payment_status !== 'paid') return json({ error: 'Payment is not complete yet.' }, 402);
    if ((s.client_reference_id || (s.metadata && s.metadata.member_id)) !== user.id) {
      return json({ error: 'This payment belongs to another account.' }, 403);
    }

    const admin = createClient(url, svc);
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
