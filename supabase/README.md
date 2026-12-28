# Card plans that renew (UAE, GCC and other countries): going live

Monthly AED 15, 3 months AED 35, yearly AED 50 for the first year and then AED 99. 3 free days, card first.
Nothing here is live until each step is done. Do them in this order.

1. In Stripe, live mode, edit the Repzo key and give it these permissions. Never put a key in this repository.
   - Write: Checkout Sessions, Customers, Subscriptions, Invoices, Products, Prices, Coupons
   - Read: Setup Intents
   The key stays in the Supabase secret `STRIPE_SECRET_KEY`. If one is missing, Stripe's error names it.
2. In Stripe, live mode, open the webhook that ends in `stripe-webhook` and choose these events:
   `checkout.session.completed`, `customer.subscription.created`, `customer.subscription.updated`,
   `customer.subscription.deleted`, `invoice.paid`, `invoice.payment_failed`, `invoice.upcoming`.
   Its signing secret stays in `STRIPE_WEBHOOK_SECRET`.
3. In Stripe, Billing, Revenue recovery, Retries: retry for 1 week, then cancel the subscription. This matches the 7 days
   that Repzo stays open after a failed renewal. In Settings, Payment methods: Apple Pay and Google Pay on.
4. Products, prices and coupons: nothing to make by hand. The first sign-up makes the product `repzo-membership`
   and the coupon `repzo-first-year-4900`.
5. Run `migrations/20261229_card_plans_that_renew.sql`.
6. Deploy `stripe-webhook` with JWT checking off, and `confirm-payment`, `plan-manage`, `delete-account` and
   `admin-actions` with it on. First compare the last two with the live versions, in case those changed.
7. Add the wording in `card-plan-terms-text.md` to the Terms, then merge the page.
8. Test with one real sign-up, one cancel, and one payment. `create-checkout` stays for the one-payment plan.

The amounts are in two places that must match: `PLANS` in `functions/_shared/stripe.ts` and `AE_PLANS` in `index.html`.
To end the New Year offer, set `first` of the yearly plan to the full price in both. People who joined keep their first year.

Who gets what: 3 free days before a first plan of any kind, once for each account and mobile number. The first-year price
once for each account and mobile number. Members who paid once or used a code have no saved card and are never charged.
