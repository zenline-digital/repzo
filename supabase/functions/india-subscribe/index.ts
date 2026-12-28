// Edge Function: india-subscribe
// Starts a rupee plan for a member whose country is India and whose mobile number is Indian (+91). Razorpay's window then asks for the UPI approval.
import { createClient } from 'jsr:@supabase/supabase-js@2';
import { cors, json, LIVE, type PlanKey, PLANS, razorpay, terms } from '../_shared/india.ts';

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors });
  try {
    const url = Deno.env.get('SUPABASE_URL')!;
    const user = (await createClient(url, Deno.env.get('SUPABASE_ANON_KEY')!, {
      global: { headers: { Authorization: req.headers.get('Authorization') || '' } },
    }).auth.getUser()).data.user;
    if (!user) return json({ error: 'Please sign in first.' }, 401);

    const body = await req.json().catch(() => ({}));
    const plan = String(body.plan || '') as PlanKey;
    if (!Object.hasOwn(PLANS, plan)) return json({ error: 'Choose a plan.' }, 400);
    const planId = Deno.env.get(PLANS[plan].env);
    if (!planId || !Deno.env.get('RAZORPAY_KEY_ID')) return json({ error: 'UPI payment is not open yet. Please try again later.' }, 503);

    const admin = createClient(url, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!);
    const { data: m } = await admin.from('members').select('country,phone').eq('id', user.id).maybeSingle();
    if (m?.country !== 'IN' || !/^\+91\d{10}$/.test(String(m.phone || '').replace(/[\s-]/g, ''))) {
      return json({ error: 'These prices are for members in India with an Indian mobile number (+91).' }, 403);
    }
    const { data: act, error: e1 } = await admin.from('subscriptions').select('id').eq('member_id', user.id).gt('expires_at', new Date().toISOString()).limit(1);
    const { data: past, error: e2 } = await admin.from('india_subscriptions').select('status,paid_until,cancelled').eq('member_id', user.id);
    if (e1 || e2) return json({ error: 'Could not start payment. Try again.' }, 500);
    if (act?.length || past?.some((p: { status: string }) => LIVE.includes(p.status))) return json({ error: 'You already have an active subscription.' }, 409);

    // Free days and the launch offer are for a member's first India plan only.
    const t = terms(plan, !past?.some((p: { paid_until: string | null }) => p.paid_until));
    if (!t) return json({ error: 'The launch offer is for new members. Please choose another plan.' }, 409);
    // Never charge an amount other than the one on their screen.
    if (Number(body.today) !== t.today) return json({ error: 'The price has changed. Please reload the page and look again.' }, 409);

    const sub = await razorpay('subscriptions', {
      plan_id: planId, total_count: PLANS[plan].cycles, quantity: 1, customer_notify: true,
      ...(t.start ? { start_at: Math.floor(t.start.getTime() / 1000) } : {}),
      ...(PLANS[plan].upfront ? { addons: [{ item: { name: 'First 3 months', amount: t.today, currency: 'INR' } }] } : {}),
      notes: { plan },
    });
    const { error } = await admin.from('india_subscriptions').insert({
      id: sub.id, member_id: user.id, plan, status: sub.status || 'created',
      today_paise: t.today, renew_paise: t.renew, first_renewal: t.start ? t.start.toISOString() : null,
    });
    if (error) return json({ error: 'Could not start payment. Try again.' }, 500);
    return json({ key: Deno.env.get('RAZORPAY_KEY_ID'), subscription_id: sub.id });
  } catch (e) {
    console.error('india-subscribe', String(e));
    return json({ error: 'Could not start payment. Try again.' }, 500);
  }
});
