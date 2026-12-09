alter table dual_agreement_payments
  add column checkout_wire_version smallint,
  add column checkout_idempotency_key text,
  add constraint dual_agreement_checkout_wire_check check (
    (checkout_wire_version is null and checkout_idempotency_key is null) or
    (checkout_wire_version is not null and checkout_wire_version = 2
      and checkout_attempted_at is not null and return_url is not null
      and checkout_idempotency_key is not null
      and checkout_idempotency_key in ('signudoc-test-payment-v1-' || id::text, 'signudoc-test-payment-v2-' || id::text))
  );
