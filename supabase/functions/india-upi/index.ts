// Edge Function: india-upi (signed-in members)
// start: choose a plan and get the UPI ID, amount and payment note.
// send:  send the 12-digit UPI reference after paying. This never opens access. An admin approves it.
// trial: 7 free days, once.
import { createClient } from 'jsr:@supabase/supabase-js@2';
import { cors, json, mail, ownerMail, type PlanKey, PLANS, rupees } from '../_shared/india.ts';

const MAX_TRIES = 5;
const LETTERS = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const newNote = () => 'RZ' + [...crypto.getRandomValues(new Uint8Array(6))].map((b) => LETTERS[b % LETTERS.length]).join('');
const no = (code: string, error: string, status = 409) => json({ error, code }, status);
const FIELDS = 'id,plan,months,amount_paise,pay_to,payee_name,note,ref,status,created_at,sent_at,expires_at';

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors });
  try {
    const url = Deno.env.get('SUPABASE_URL')!;
    const user = (await createClient(url, Deno.env.get('SUPABASE_ANON_KEY')!, {
      global: { headers: { Authorization: req.headers.get('Authorization') || '' } },
    }).auth.getUser()).data.user;
    if (!user) return json({ error: 'Please sign in first.' }, 401);
    const body = await req.json().catch(() => ({}));
    const admin = createClient(url, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!);

    // Sending the reference stays open whatever changed since they started, because the money may have left already.
    if (body.action === 'send') {
      const ref = String(body.ref || '').replace(/\s/g, '');
      if (!/^\d{12}$/.test(ref)) return no('ref_format', 'Enter the 12-digit UPI transaction ID from your UPI app.', 400);
      const { data: p } = await admin.from('india_upi_payments').select(FIELDS + ',tries').eq('id', String(body.id || '')).eq('member_id', user.id).maybeSingle();
      if (!p) return no('gone', 'This payment was not found. Please reload the page.', 404);
      if (p.status === 'approved') return no('done', 'This payment is already approved.');
      if (p.tries >= MAX_TRIES) return no('tries', 'Please write to hello@thugfit.ae, so we can check it with you.');
      const { data: row, error } = await admin.from('india_upi_payments')
        .update({ ref, status: 'waiting', sent_at: new Date().toISOString(), tries: p.tries + 1 })
        .eq('id', p.id).eq('tries', p.tries).in('status', ['started', 'waiting', 'rejected']).select(FIELDS).maybeSingle();
      if (error?.code === '23505') return no('ref_used', 'This transaction ID was already sent. Check the number, or write to hello@thugfit.ae.');
      if (error || !row) return no('again', 'Could not send it. Please try again.', 500);
      const { data: m } = await admin.from('members').select('full_name').eq('id', user.id).maybeSingle();
      const plan = PLANS[row.plan as PlanKey];
      await mail(ownerMail(), `Repzo: check a ${rupees(row.amount_paise)} UPI payment`,
`${m?.full_name || 'A member'} says they paid ${rupees(row.amount_paise)} for ${plan.name}.

UPI reference: ${row.ref}
Note: ${row.note}

1. Look for this payment in your bank or UPI app. The amount and the reference must match.
2. Then approve or reject it: https://repzo.thethugfit.com/admin (India payments)

This mail is not proof of payment.`);
      return json({ ok: true, payment: row });
    }

    const { data: m } = await admin.from('members').select('country,phone,status').eq('id', user.id).maybeSingle();
    if (m?.country !== 'IN' || !/^\+91\d{10}$/.test(String(m.phone || '').replace(/[\s-]/g, ''))) {
      return no('not_india', 'These prices are for members in India with an Indian mobile number (+91).', 403);
    }
    const { data: set } = await admin.from('india_settings').select('upi_id,payee_name,monthly_on').eq('id', 1).maybeSingle();
    if (!set?.upi_id || !set.payee_name) return no('closed', 'UPI payment is not open yet. Please try again later.', 503);

    if (body.action === 'trial') {
      const { data, error } = await admin.rpc('india_trial', { p_member: user.id });
      if (error) return no('again', 'Could not start. Please try again.', 500);
      return data.error ? no('trial_used', data.error) : json({ ok: true });
    }

    if (body.action === 'start') {
      const plan = String(body.plan || '') as PlanKey;
      if (!Object.hasOwn(PLANS, plan) || (plan === 'in_monthly' && !set.monthly_on)) return no('plan', 'Choose a plan.', 400);
      // Never ask for an amount other than the one on their screen.
      if (Number(body.amount) !== PLANS[plan].amount) return no('price', 'The price has changed. Please reload the page and look again.');
      const { data: act, error: e1 } = await admin.from('subscriptions').select('plan').eq('member_id', user.id).gt('expires_at', new Date().toISOString());
      const { data: past, error: e2 } = await admin.from('india_upi_payments').select('id,status').eq('member_id', user.id);
      if (e1 || e2) return no('again', 'Could not start. Please try again.', 500);
      if (act?.some((s: { plan: string }) => !s.plan.startsWith('in_'))) return no('active', 'You already have an active subscription.');
      if (past?.some((p: { status: string }) => p.status === 'waiting')) return no('waiting', 'Your last payment is still being checked.');
      if (plan === 'in_launch' && past?.some((p: { status: string }) => p.status === 'approved')) return no('offer_used', 'The launch offer is for new members. Please choose another plan.');

      const vals = { plan, months: PLANS[plan].months, amount_paise: PLANS[plan].amount, pay_to: set.upi_id, payee_name: set.payee_name, created_at: new Date().toISOString() };
      const open = past?.find((p: { status: string }) => p.status === 'started');
      const { data: row, error } = open
        ? await admin.from('india_upi_payments').update(vals).eq('id', open.id).eq('status', 'started').select(FIELDS).maybeSingle()
        : await admin.from('india_upi_payments').insert({ ...vals, member_id: user.id, note: newNote() }).select(FIELDS).maybeSingle();
      if (error || !row) return no('again', 'Could not start. Please try again.', 500);
      return json({ payment: row });
    }
    return json({ error: 'Unknown action.' }, 400);
  } catch (e) {
    console.error('india-upi', String(e));
    return json({ error: 'Something went wrong. Please try again.' }, 500);
  }
});
