// Edge Function: delete-account
// Deletes the signed-in member's account and all of their data on the server.
// Same as the live version 3, plus one step: a rupee plan is cancelled first, so it can't go on charging.
import { createClient } from 'jsr:@supabase/supabase-js@2';
import { cancelFor, cors, json } from '../_shared/india.ts';

// Removes the member's attachments and feedback. Profile, consents, weights, workouts and logins
// are removed by the database when the account is deleted (they are linked to the account).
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
    try {
      await cancelFor(admin, user.id);
    } catch (e) {
      console.error('delete-account cancel', String(e));
      return json({ error: 'Your UPI plan could not be cancelled, so the account was not deleted. Please try again.' }, 502);
    }
    await purgeMember(admin, user.id);
    const { error } = await admin.auth.admin.deleteUser(user.id);
    if (error) return json({ error: error.message }, 500);
    return json({ ok: true });
  } catch (e) {
    return json({ error: String(e) }, 500);
  }
});
