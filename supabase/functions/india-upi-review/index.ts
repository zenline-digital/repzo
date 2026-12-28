// Edge Function: india-upi-review (admins only)
// approve or reject a UPI payment, and save the India settings. Every step is in the admin audit log.
import { createClient } from 'jsr:@supabase/supabase-js@2';
import { cors, json, mail, ownerMail, UPI_ID } from '../_shared/india.ts';

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors });
  try {
    const url = Deno.env.get('SUPABASE_URL')!;
    const user = (await createClient(url, Deno.env.get('SUPABASE_ANON_KEY')!, {
      global: { headers: { Authorization: req.headers.get('Authorization') || '' } },
    }).auth.getUser()).data.user;
    if (!user) return json({ error: 'Please sign in first.' }, 401);
    const admin = createClient(url, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!);
    const { data: isAdm } = await admin.from('admins').select('email').eq('email', (user.email || '').toLowerCase()).maybeSingle();
    if (!isAdm) return json({ error: 'Not authorised.' }, 403);
    const body = await req.json().catch(() => ({}));

    if (body.action === 'approve' || body.action === 'reject') {
      const { data, error } = await admin.rpc('india_upi_' + body.action, { p_id: String(body.id || ''), p_admin: user.email });
      if (error) return json({ error: 'Not saved. Please try again.' }, 500);
      if (data.error) return json({ error: data.error }, 409);
      const { data: m } = data.member_id
        ? await admin.from('members').select('email').eq('id', data.member_id).maybeSingle() : { data: null };
      const day = (t: string) => new Date(t).toLocaleDateString('en-GB', { timeZone: 'Asia/Kolkata', day: 'numeric', month: 'long', year: 'numeric' });
      const mailed = await (body.action === 'approve'
        ? mail(m?.email || '', 'Your Repzo plan is open', `Thank you. Your payment is confirmed and your plan is open until ${day(data.expires_at)}.\n\nOpen Repzo: https://repzo.thethugfit.com\n\nThe plan does not renew by itself. You choose again when it ends.`)
        : mail(m?.email || '', 'We could not match your Repzo payment', `We could not match your payment with the transaction ID you sent.\n\nIf you paid, do not pay again. Open Repzo, check the 12-digit UPI transaction ID and send it again: https://repzo.thethugfit.com\n\nOr reply to this mail with a picture of the payment.`));
      return json({ ok: true, mailed });
    }

    if (body.action === 'settings') {
      const upi = String(body.upi_id || '').trim(); const name = String(body.payee_name || '').trim().slice(0, 80);
      if (upi && !UPI_ID.test(upi)) return json({ error: 'That UPI ID is not in the right form. It looks like name@bank.' }, 400);
      if (upi && !name) return json({ error: 'Add the name that UPI apps show for this ID.' }, 400);
      const { data: old } = await admin.from('india_settings').select('upi_id').eq('id', 1).maybeSingle();
      const { error } = await admin.from('india_settings').update({
        upi_id: upi || null, payee_name: name || null, monthly_on: body.monthly_on === true, updated_at: new Date().toISOString(),
      }).eq('id', 1);
      if (error) return json({ error: 'Not saved. Please try again.' }, 500);
      const changed = (old?.upi_id || '') !== upi;
      await admin.from('admin_audit_log').insert({ admin_name: user.email, action: 'india_settings', member_id: null,
        detail: (changed ? (upi ? 'UPI ID changed' : 'UPI ID removed, rupee plans closed') : 'UPI ID not changed') + ', monthly plan ' + (body.monthly_on === true ? 'on' : 'off') });
      // The money goes to this ID, so the owner hears of every change.
      if (changed) await mail(ownerMail(), 'Repzo: the UPI ID was changed', `The UPI ID for India payments was ${upi ? 'changed' : 'removed'} on the admin page by ${user.email}. If this was not you, open https://repzo.thethugfit.com/admin and correct it now.`);
      return json({ ok: true });
    }
    return json({ error: 'Unknown action.' }, 400);
  } catch (e) {
    console.error('india-upi-review', String(e));
    return json({ error: 'Something went wrong. Please try again.' }, 500);
  }
});
