-- One access row for each Stripe payment, when the browser and Stripe's message arrive together.
create unique index if not exists subscriptions_stripe_ref_idx
  on public.subscriptions (payment_ref) where source = 'stripe';
