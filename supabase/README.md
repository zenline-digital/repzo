# Card plans that renew (UAE, GCC and other countries): going live

Monthly AED 15, 3 months AED 35, yearly AED 50 for the first year and then AED 99. Monthly is paid on the day.
3 months and yearly start with 3 free days, card first.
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
5. Keep a copy of the live `stripe-webhook`, `confirm-payment`, `delete-account` and `admin-actions`, and compare them with
   the versions this branch started from.
6. Run `migrations/20261229_card_plans_that_renew.sql`. It only adds: one column, two empty tables, two functions and more
   allowed plan names. No member row changes.
7. Deploy `stripe-webhook` with JWT checking off, then `confirm-payment`, `plan-manage`, `delete-account` and
   `admin-actions` with it on. The old page keeps working with these.
8. Merge the page last. The Terms on this branch already have the new wording.
9. Test with one real sign-up on your own account, one cancel and one payment. `create-checkout` stays for the
   one-payment plan of members in India with a +91 number.

## Faster payment page, Change plan and Payments: going live

This adds to what is live since 29 December 2026 (commit 0ee2c06). The old page keeps working with the new functions, so the order below leaves nobody stuck.

1. In Stripe, live mode, edit the Repzo key: set **Charges and Refunds** to **Read**. It is for the refunds and the last four digits on the
   Payments page. Without it the page still works, but a refunded payment says Paid. Change plan needs nothing new, because plan changes come under Subscriptions: Write.
2. Run `migrations/20261231_change_plan.sql`. It adds two columns and one trigger, and gives the AED 50 first year once. No member row changes.
3. Deploy `stripe-webhook` with JWT checking off, then `plan-manage`, `confirm-payment`, `delete-account` and `admin-actions` with it on.
4. Merge the page last. Phones that are open get the update bar by themselves.
5. Test on your own account: change plan and take it back (nothing is charged), then look at Payments.

How it works: the app asks for the functions in `eu-west-1`, next to the database. The pay page wakes them while it shows.
A plan change is a Stripe subscription schedule that starts the new plan when the paid time ends. In the free days the plan is swapped at once and the last free day stays.
Way back: put the page of 0ee2c06 back. Keep the new functions while a change waits, because they are what drops it when a member cancels. Leave the database.

## The way back

- **Page:** put the last page before the merge back. The old one-year page then works as before.
- **Functions:** put the copies from step 5 back only if nobody has started a renewing plan yet. After that, keep the new
  ones, because they are what stops a plan when a member cancels or deletes the account.
- **Database:** leave it. What was added is not used by the old page. Don't drop the tables once a plan has started.
- **Someone was charged by mistake:** cancel and refund that plan in Stripe. Repzo follows by itself.

The amounts are in two places that must match: `PLANS` in `functions/_shared/stripe.ts` and `AE_PLANS` in `index.html`.
The New Year offer ends by itself on 31 January 2027, Dubai time: `OFFER_END` and `AE_OFFER_END`, in the same two files.
People who started by then keep their first year.

Who gets what: 3 free days on 3 months or yearly, only before a first plan of any kind (a paid month counts), once for each account, mobile number and email address,
also after the account is deleted (`used_trials` keeps a one-way code of the address). Cancelling in the free days ends them at once. The first-year price
once for each account and mobile number. Members who paid once or used a code have no saved card and are never charged.
