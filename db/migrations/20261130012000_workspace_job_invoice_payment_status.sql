-- An internal Mainnet invoice records the signed amount with payment status
-- unassessed. Preserve existing invoice rows and require false for Sandbox.
ALTER TABLE workspace_job_invoices
  ALTER COLUMN payment_due DROP NOT NULL,
  ADD CONSTRAINT workspace_job_invoice_sandbox_payment
    CHECK (network <> 'sandbox' OR payment_due IS FALSE);
