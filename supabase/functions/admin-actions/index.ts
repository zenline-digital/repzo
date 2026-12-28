// Edge Function: admin-actions (admins only)
// Edit a member, reset their password, suspend or reactivate, delete, and manage promotions.
// Every action is written to the admin audit log.
// Same as the live version 6, plus one step: deleting a member, suspending them or ending their
// subscription stops a card plan at Stripe first, so it can't go on charging.
import { createClient } from 'jsr:@supabase/supabase-js@2';
import { cors, json, stopFor } from '../_shared/stripe.ts';

// deno-lint-ignore no-explicit-any
async function purgeMember(admin: any, id: string) {
  const { data: files } = await admin.storage.from('feedback-attachments').list(id, { limit: 1000 });
  if (files && files.length) {
    // deno-lint-ignore no-explicit-any
    await admin.storage.from('feedback-attachments').remove(files.map((f: any) => id + '/' + f.name));
  }
  await admin.from('feedback').delete().eq('member_id', id);
  await admin.from('promo_clicks').update({ member_id: null }).eq('member_id', id);
}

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

    const admin = createClient(url, svc);
    const { data: isAdm } = await admin.from('admins').select('email')
      .eq('email', (user.email || '').toLowerCase()).maybeSingle();
    if (!isAdm) return json({ error: 'Not authorised.' }, 403);

    const body = await req.json().catch(() => ({}));
    const action = String(body.action || '');
    const mid: string | null = body.member_id || null;
    const d = body.data || {};
    const audit = (detail: string) =>
      admin.from('admin_audit_log').insert({ admin_name: user.email, action, member_id: mid, detail: detail || '' });

    if (mid && ['delete', 'suspend', 'end_subscription'].includes(action) && (action !== 'delete' || d.confirm === 'DELETE')) {
      try {
        await stopFor(admin, mid);
      } catch (e) {
        console.error('admin-actions stop', String(e));
        return json({ error: 'The card plan could not be stopped at Stripe, so nothing was changed. Please try again.' }, 502);
      }
    }

    if (action === 'edit') {
      if (!mid) return json({ error: 'No member selected.' }, 400);
      const upd: Record<string, unknown> = {};
      for (const k of ['full_name', 'phone', 'country', 'region', 'country_other', 'date_of_birth']) {
        if (k in d) upd[k] = d[k] || null;
      }
      if (d.email) {
        const e = String(d.email).trim().toLowerCase();
        const { error } = await admin.auth.admin.updateUserById(mid, { email: e });
        if (error) return json({ error: error.message }, 400);
        upd.email = e;
      }
      if (Object.keys(upd).length) {
        const { error } = await admin.from('members').update(upd).eq('id', mid);
        if (error) return json({ error: error.message }, 500);
      }
      await audit('edited: ' + Object.keys(upd).join(', '));
      return json({ ok: true });
    }

    if (action === 'suspend' || action === 'reactivate') {
      if (!mid) return json({ error: 'No member selected.' }, 400);
      const { error } = await admin.auth.admin.updateUserById(mid, { ban_duration: action === 'suspend' ? '876000h' : 'none' });
      if (error) return json({ error: error.message }, 400);
      await admin.from('members').update({ status: action === 'suspend' ? 'suspended' : 'active' }).eq('id', mid);
      await audit(action);
      return json({ ok: true });
    }

    if (action === 'reset_password') {
      if (!mid) return json({ error: 'No member selected.' }, 400);
      const { data: m } = await admin.from('members').select('email').eq('id', mid).maybeSingle();
      if (!m || !m.email) return json({ error: 'Member not found.' }, 404);
      const anonClient = createClient(url, anon);
      const { error } = await anonClient.auth.resetPasswordForEmail(m.email, { redirectTo: 'https://repzo.thethugfit.com/' });
      if (error) return json({ error: error.message }, 500);
      await audit('password reset email sent');
      return json({ ok: true });
    }

    if (action === 'delete') {
      if (!mid) return json({ error: 'No member selected.' }, 400);
      if (d.confirm !== 'DELETE') return json({ error: 'Type DELETE to confirm.' }, 400);
      await purgeMember(admin, mid);
      const { error } = await admin.auth.admin.deleteUser(mid);
      if (error) return json({ error: error.message }, 500);
      await audit('member account and data deleted');
      return json({ ok: true });
    }

    if (action === 'promo_save') {
      const row = {
        title_en: String(d.title_en || '').trim(), title_ar: d.title_ar || null,
        text_en: d.text_en || null, text_ar: d.text_ar || null,
        url: String(d.url || '').trim(), active: !!d.active, sort_order: Number(d.sort_order) || 0,
      };
      if (!row.title_en || !row.url) return json({ error: 'Title and link are required.' }, 400);
      const res = d.id
        ? await admin.from('promotions').update(row).eq('id', d.id)
        : await admin.from('promotions').insert(row);
      if (res.error) return json({ error: res.error.message }, 500);
      await audit('promotion saved: ' + row.title_en);
      return json({ ok: true });
    }

    if (action === 'promo_delete') {
      const { error } = await admin.from('promotions').delete().eq('id', d.id);
      if (error) return json({ error: error.message }, 500);
      await audit('promotion deleted');
      return json({ ok: true });
    }

    if (action === 'grant_subscription') {
      if (!mid) return json({ error: 'No member selected.' }, 400);
      const exp = new Date(); exp.setFullYear(exp.getFullYear() + 1);
      const { error } = await admin.from('subscriptions').insert({
        member_id: mid, plan: 'admin_grant', source: 'admin:' + user.email, expires_at: exp.toISOString(), amount_fils: 0,
      });
      if (error) return json({ error: error.message }, 500);
      await audit('granted 1 year');
      return json({ ok: true });
    }
    if (action === 'end_subscription') {
      if (!mid) return json({ error: 'No member selected.' }, 400);
      const { error } = await admin.from('subscriptions').update({ expires_at: new Date().toISOString() }).eq('member_id', mid).gt('expires_at', new Date().toISOString());
      if (error) return json({ error: error.message }, 500);
      await audit('subscription ended');
      return json({ ok: true });
    }

    if (action === 'program_review') {
      const status = d.status === 'approved' ? 'approved' : 'rejected';
      const { error } = await admin.from('community_programs').update({
        status, reject_reason: status === 'rejected' ? String(d.reason || '').slice(0, 500) : null,
        reviewed_at: new Date().toISOString(), reviewed_by: user.email,
      }).eq('id', d.id);
      if (error) return json({ error: error.message }, 500);
      await audit(status + ': program ' + d.id);
      return json({ ok: true });
    }

    return json({ error: 'Unknown action.' }, 400);
  } catch (e) {
    return json({ error: String(e) }, 500);
  }
});
