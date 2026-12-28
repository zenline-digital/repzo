// Shared by the two India functions: plans, answers and mail.
export const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
};
export const json = (b: unknown, status = 200) =>
  new Response(JSON.stringify(b), { status, headers: { ...cors, 'Content-Type': 'application/json' } });

// Amounts are in paise. Keep them the same as IN_PLANS in index.html.
export const PLANS = {
  in_launch: { name: 'First 3 months', amount: 19900, months: 3 }, // a member's first paid plan only
  in_yearly: { name: 'Yearly', amount: 79900, months: 12 },
  in_monthly: { name: 'Monthly', amount: 9900, months: 1 }, // only while it is on in the settings
} as const;
export type PlanKey = keyof typeof PLANS;

export const UPI_ID = /^[a-z0-9._-]{2,64}@[a-z][a-z0-9]{1,31}$/i;
export const rupees = (paise: number) => '₹' + (paise / 100).toLocaleString('en-IN');

/** Mail through the service that the feedback form uses. A failed mail never stops a payment step. */
export async function mail(to: string, subject: string, text: string): Promise<boolean> {
  const key = Deno.env.get('RESEND_API_KEY');
  if (!key || !to) return false;
  try {
    const r = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from: 'Repzo <noreply@mail.thethugfit.com>', to: [to], reply_to: 'hello@thugfit.ae', subject, text }),
    });
    if (!r.ok) console.error('mail not sent', r.status);
    return r.ok;
  } catch (e) {
    console.error('mail not sent', String(e));
    return false;
  }
}
export const ownerMail = () => Deno.env.get('INDIA_NOTIFY_EMAIL') || 'hello@thugfit.ae';
