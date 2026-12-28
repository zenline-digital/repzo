# India plans by direct UPI: going live

The member pays the owner's own UPI ID and sends the 12-digit UPI reference. An admin checks the bank and approves.
Nothing about India is live until each step is done. Do them in this order.

1. Run `migrations/20261229_india_direct_upi.sql`.
2. Deploy `india-upi` and `india-upi-review`, both with JWT checking on.
3. Optional: set the secret `INDIA_NOTIFY_EMAIL` for the "check a payment" mail. Without it, the mail goes to hello@thugfit.ae.
   Mail uses the `RESEND_API_KEY` that the feedback form uses.
4. Add the wording in `india-terms-text.md` to the Terms and Privacy pages, then merge.
   Members in India still see the UAE plan, because no UPI ID is saved.
5. The owner opens /admin, India payments, and saves the UPI ID and its name. This opens the rupee plans.
   Never put the UPI ID in this public repository.
6. Test with one real payment from another person's phone: pay, send the reference, approve.
   To close the plans again, clear the UPI ID and save.

The amounts are in two places that must match: `PLANS` in `functions/_shared/india.ts` and `IN_PLANS` in `index.html`.
The server refuses to start when they differ. ₹99 a month is a tick box on the admin page.

The earlier version with Razorpay and automatic renewal is kept on the branch `claude/india-razorpay-later`.

# UAE plan: Stripe's message

Live since 28 December 2026: `stripe-webhook` with JWT checking off, `confirm-payment` with it on, and
`migrations/20261228_one_row_per_stripe_payment.sql`.
