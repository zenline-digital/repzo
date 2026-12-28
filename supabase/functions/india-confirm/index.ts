// Edge Function: india-confirm
// Called when Razorpay's window reports a success. Checks the signature, then asks Razorpay for the
// subscription, so access starts even if the webhook is late.
import { createClient } from 'jsr:@supabase/supabase-js@2';
import { cors, hmacHex, json, razorpay, same, sync } from '../_shared/india.ts';

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors });
  try {
    const url = Deno.env.get('SUPABASE_URL')!;
    const user = (await createClient(url, Deno.env.get('SUPABASE_ANON_KEY')!, {
      global: { headers: { Authorization: req.headers.get('Authorization') || '' } },
    }).auth.getUser()).data.user;
    if (!user) return json({ error: 'Please sign in first.' }, 401);
    const secret = Deno.env.get('RAZORPAY_KEY_SECRET');
    if (!secret) return json({ error: 'Payment is not connected.' }, 503);

    const b = await req.json().catch(() => ({}));
    const admin = createClient(url, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!);
    // The subscription must be one that we made for this member.
    const { data: row } = await admin.from('india_subscriptions').select('id').eq('id', String(b.subscription_id || '')).eq('member_id', user.id).maybeSingle();
    if (!row) return json({ error: 'This payment belongs to another account.' }, 403);
    if (!same(await hmacHex(secret, String(b.payment_id || '') + '|' + row.id), String(b.signature || ''))) {
      return json({ error: 'Could not check the payment. Try again.' }, 400);
    }
    const res = await sync(admin, await razorpay('subscriptions/' + row.id));
    return json({ ok: !!res?.active, waiting: !res?.active });
  } catch (e) {
    console.error('india-confirm', String(e));
    return json({ error: 'Could not check the payment. Try again.' }, 500);
  }
});
