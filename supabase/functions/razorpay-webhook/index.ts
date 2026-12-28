// Edge Function: razorpay-webhook
// Razorpay calls this at each approval, renewal, failed payment and cancellation.
// Deploy it with JWT checking OFF (Razorpay has no sign-in here). The signature is the check.
import { createClient } from 'jsr:@supabase/supabase-js@2';
import { hmacHex, razorpay, same, sync } from '../_shared/india.ts';

Deno.serve(async (req) => {
  const raw = await req.text();
  const secret = Deno.env.get('RAZORPAY_WEBHOOK_SECRET');
  if (!secret || !same(await hmacHex(secret, raw), req.headers.get('X-Razorpay-Signature') || '')) {
    return new Response('bad signature', { status: 400 });
  }
  try {
    const event = JSON.parse(raw);
    const id = event?.payload?.subscription?.entity?.id;
    if (!String(event.event || '').startsWith('subscription.') || !id) return new Response('ignored');
    // Messages can come twice or out of order, so ask Razorpay how the subscription stands now.
    const admin = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!);
    const { data: mine } = await admin.from('india_subscriptions').select('id').eq('id', id).maybeSingle();
    if (!mine) return new Response('not ours');
    await sync(admin, await razorpay('subscriptions/' + id));
    return new Response('ok');
  } catch (e) {
    console.error('razorpay-webhook', String(e));
    return new Response('try again', { status: 500 }); // Razorpay sends it again
  }
});
