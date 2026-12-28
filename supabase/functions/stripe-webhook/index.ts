// Edge Function: stripe-webhook
// Stripe calls this after a successful payment. It checks the signature, then activates 1 year.
// Needs the secrets STRIPE_WEBHOOK_SECRET and SUPABASE_SERVICE_ROLE_KEY.
// Deploy with JWT checking OFF: Stripe has no sign-in here, so with it on every message is refused.
import { createClient } from 'jsr:@supabase/supabase-js@2';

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
  if (event.type !== 'checkout.session.completed') return new Response('ignored', { status: 200 });
  const s = event.data.object;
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
