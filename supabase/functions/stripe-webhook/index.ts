// Edge Function: stripe-webhook
// Stripe calls this after a payment. It checks the signature, then opens 1 year (one payment) or
// brings a plan that renews up to date (started, renewed, failed, cancelled).
// Needs the secrets STRIPE_WEBHOOK_SECRET, STRIPE_SECRET_KEY and SUPABASE_SERVICE_ROLE_KEY.
// Events: checkout.session.completed, customer.subscription.created, .updated and .deleted,
// invoice.paid, invoice.payment_failed, invoice.upcoming.
// Deploy with JWT checking OFF: Stripe has no sign-in here, so with it on every message is refused.
import { createClient } from 'jsr:@supabase/supabase-js@2';
import { aed, day, mail, mailStarted, PLANS, SITE, stripe, sync } from '../_shared/stripe.ts';

async function verify(payload: string, header: string, secret: string): Promise<boolean> {
  const parts = Object.fromEntries(header.split(',').map((p) => p.split('=') as [string, string]));
  const t = parts['t']; const v1 = parts['v1'];
  if (!secret || !t || !v1) return false;
  if (!(Math.abs(Date.now() / 1000 - Number(t)) <= 300)) return false; // reject old requests
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(`${t}.${payload}`));
  const hex = [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, '0')).join('');
  return hex === v1;
}

Deno.serve(async (req) => {
  const payload = await req.text();
  const secret = Deno.env.get('STRIPE_WEBHOOK_SECRET') || '';
  // Stripe shows this answer in its list of deliveries, so a missing secret is easy to find.
  if (!secret) return new Response('webhook secret is not set', { status: 503 });
  const ok = await verify(payload, req.headers.get('Stripe-Signature') || '', secret);
  if (!ok) return new Response('bad signature', { status: 400 });

  const event = JSON.parse(payload);
  const s = event.data.object;
  // Plans that renew. Stripe is asked for the state now, so late, repeated or mixed-up messages do no harm.
  const subId = event.type.startsWith('customer.subscription.') ? s.id
    : event.type.startsWith('invoice.') ? (s.parent?.subscription_details?.subscription || s.subscription || '')
    : event.type === 'checkout.session.completed' && s.mode === 'subscription' ? s.subscription : '';
  if (subId) {
    try {
      const admin = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!);
      const id = typeof subId === 'string' ? subId : subId.id;
      const r = await sync(admin, id);
      if (!r) return new Response('not a Repzo plan', { status: 200 });
      if (r.gone) { // the account was deleted while the payment page was open: nothing may be charged for it
        if (['trialing', 'active', 'past_due'].includes(r.sub.status)) await stripe('subscriptions/' + id, null, 'DELETE');
        return new Response('member not found', { status: 200 });
      }
      if (r.isNew) await mailStarted(admin, r);
      const p = PLANS[r.plan];
      const to = async () => (await admin.from('members').select('email').eq('id', r.memberId).maybeSingle()).data?.email || '';
      if (event.type === 'invoice.payment_failed' && s.attempt_count === 1 && r.late) {
        await mail(await to(), 'Your Repzo payment did not go through', `We could not take ${aed(s.amount_due)} from your card. Repzo stays open until ${day(r.expires)}, and your bank may be asked again in that time.\n\nTo use another card or to cancel, open Repzo and go to Account: ${SITE}`);
      }
      // A year or 3 months is long enough to forget. Monthly plans get no reminder, unless another plan starts next.
      if (event.type === 'invoice.upcoming' && r.next && r.sub.status === 'active' && !r.stop) {
        const q = PLANS[r.next.plan];
        await mail(await to(), 'Your Repzo plan changes soon', `${q.name} starts on ${day(r.until)}, and we then take ${aed(r.next.first)} from your card. ${r.next.first !== r.next.renew ? 'After the first year it' : 'It'} renews at ${aed(r.next.renew)} ${q.every}.\n\nTo keep your plan as it is, or to cancel, open Repzo and go to Account before that day: ${SITE}`);
      } else if (event.type === 'invoice.upcoming' && r.plan !== 'ae_monthly' && r.sub.status === 'active' && !r.stop) {
        await mail(await to(), 'Your Repzo plan renews soon', `Your plan renews on ${day(r.until)}, and we then take ${aed(p.amount)} from your card.\n\nTo cancel before that, open Repzo, go to Account and press Cancel plan: ${SITE}`);
      }
      return new Response('ok', { status: 200 });
    } catch (e) {
      console.error('stripe-webhook', event.type, String(e));
      return new Response('try again', { status: 500 });
    }
  }
  if (event.type !== 'checkout.session.completed' || (s.mode && s.mode !== 'payment')) return new Response('ignored', { status: 200 });
  if (s.payment_status !== 'paid') return new Response('not paid', { status: 200 });
  // create-checkout puts the member id in the metadata. Payments of another shop on the same Stripe account have none.
  const memberId = String(s.metadata?.member_id || '');
  if (!/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(memberId)) return new Response('not a Repzo payment', { status: 200 });

  const admin = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!);
  // Do not activate the same payment twice
  const { data: dup } = await admin.from('subscriptions').select('id').eq('payment_ref', s.id).maybeSingle();
  if (dup) return new Response('already recorded', { status: 200 });

  const expires = new Date(); expires.setFullYear(expires.getFullYear() + 1);
  const { error } = await admin.from('subscriptions').insert({
    member_id: memberId, plan: 'paid_1y', source: 'stripe', expires_at: expires.toISOString(),
    amount_fils: s.amount_total || 5000, payment_ref: s.id,
  });
  // 23505: the browser recorded this payment a moment earlier. 23503: the member deleted their account.
  // Any other error: Stripe sends it again.
  if (error && error.code === '23503') {
    console.error('stripe-webhook: paid, but the member no longer exists', s.id);
    return new Response('member not found', { status: 200 });
  }
  if (error && error.code !== '23505') {
    console.error('stripe-webhook', error.message);
    return new Response('try again', { status: 500 });
  }
  return new Response('ok', { status: 200 });
});
