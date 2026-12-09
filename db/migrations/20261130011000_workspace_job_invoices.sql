-- Raising an internal invoice persists the financial and signed scope facts
-- together with its booking. A unique booking keeps retries idempotent.
CREATE TABLE workspace_job_invoices (
  booking_sequence bigint PRIMARY KEY REFERENCES workspace_job_bookings(sequence) ON DELETE CASCADE,
  id uuid NOT NULL UNIQUE DEFAULT gen_random_uuid(),
  network text NOT NULL CHECK (network IN ('mainnet', 'sandbox')),
  payment_due boolean NOT NULL CHECK (network <> 'sandbox' OR NOT payment_due),
  currency text NOT NULL CHECK (currency IN ('AUD', 'USD', 'NZD', 'CAD', 'GBP', 'EUR')),
  amount_minor numeric(40,0) NOT NULL CHECK (amount_minor >= 0),
  signed_scope jsonb NOT NULL CHECK (jsonb_typeof(signed_scope) = 'array'),
  raised_at bigint NOT NULL,
  checked_at bigint NOT NULL,
  superseded_at bigint
);

-- Approval selection and changes serialize within the workspace. A workspace
-- key also covers historical receipt links that lack a successor draft row.
CREATE FUNCTION workspace_job_lock_quote_changes() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended(
    'workspace-job:' || CASE WHEN TG_OP = 'DELETE' THEN OLD.workspace_id ELSE NEW.workspace_id END, 0
  ));
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER workspace_job_lock_successor_family ON dual_contract_successors;
DROP FUNCTION workspace_job_lock_successor_family();

CREATE TRIGGER workspace_job_lock_successor_changes
  BEFORE INSERT OR UPDATE OR DELETE ON dual_contract_successors
  FOR EACH ROW EXECUTE FUNCTION workspace_job_lock_quote_changes();

CREATE TRIGGER workspace_job_lock_withdrawals
  BEFORE INSERT OR UPDATE OF state OR DELETE ON dual_tenant_withdrawals
  FOR EACH ROW EXECUTE FUNCTION workspace_job_lock_quote_changes();

-- The legacy release path can expose a linked receipt without a draft link.
-- Freeze that reveal on the same lock as the booking and invoice decisions.
CREATE TRIGGER workspace_job_lock_released_successors
  BEFORE INSERT OR UPDATE OF registration, completion_released_at ON dual_tenant_agreements
  FOR EACH ROW
  WHEN ((CASE WHEN NEW.registration IS JSON THEN
    NEW.registration::jsonb #>> '{record,stages,0,snapshot,predecessor}'
  END) IS NOT NULL)
  EXECUTE FUNCTION workspace_job_lock_quote_changes();
