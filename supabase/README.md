# India plans: going live

Nothing in this folder is live until each step is done. Do them in this order.

1. At Razorpay, in test mode first: make two plans, ₹199 every month and ₹999 every year.
2. In Supabase, add the secrets `RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET`, `RAZORPAY_WEBHOOK_SECRET`,
   `RAZORPAY_PLAN_MONTHLY` and `RAZORPAY_PLAN_YEARLY`. Never put them in this repository.
3. Run `migrations/20261228_india_subscriptions.sql`.
4. Deploy `india-subscribe`, `india-confirm`, `india-cancel` and `delete-account` with JWT checking on,
   and `razorpay-webhook` with JWT checking off.
5. In the live `admin-actions` function, call `cancelFor(admin, mid)` before a member is deleted and in
   `end_subscription`. In `end_subscription`, also set `paid_until` and `first_renewal` to now on that
   member's `india_subscriptions` rows, or the next message from Razorpay opens access again.
6. At Razorpay, add the webhook address of `razorpay-webhook` for the `subscription.*` events.
7. Test one approval, one renewal, one failed renewal and one cancellation in test mode.
8. Merge the page, then change the keys and plan ids to the live ones.

The amounts are in two places that must match: `PLANS` in `functions/_shared/india.ts` and `IN_PLANS`
in `index.html`. The server refuses a payment when they differ.

# UAE plan: Stripe's message is refused today

Live, `stripe-webhook` has JWT checking on, so Supabase refuses Stripe's message before the function runs.
A member who pays and closes the page before Repzo opens again gets no access. To fix it, with no wait for
the India plans: run `migrations/20261228_one_row_per_stripe_payment.sql`, deploy `confirm-payment` with JWT
checking on and `stripe-webhook` with it off (see `config.toml`), then check in Stripe that the webhook
points at this function for `checkout.session.completed`, and resend a test event.
