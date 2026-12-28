// Edge Function: india-cancel
// The member stops their rupee plan. No more payments; access stays until the paid time ends.
import { createClient } from 'jsr:@supabase/supabase-js@2';
import { cancelFor, cors, json } from '../_shared/india.ts';

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors });
  try {
    const url = Deno.env.get('SUPABASE_URL')!;
    const user = (await createClient(url, Deno.env.get('SUPABASE_ANON_KEY')!, {
      global: { headers: { Authorization: req.headers.get('Authorization') || '' } },
    }).auth.getUser()).data.user;
    if (!user) return json({ error: 'Please sign in first.' }, 401);
    const n = await cancelFor(createClient(url, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!), user.id);
    return n ? json({ ok: true }) : json({ error: 'There is no plan to cancel.' }, 404);
  } catch (e) {
    console.error('india-cancel', String(e));
    return json({ error: 'Could not cancel. Try again, or stop AutoPay in your UPI app.' }, 500);
  }
});
