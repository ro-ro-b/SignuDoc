-- A null name retains the public format already allocated to a saved intent.
ALTER TABLE dual_work_order_versions ADD COLUMN public_template_name text;
ALTER TABLE dual_completion_policies ADD COLUMN public_template_name text;
ALTER TABLE dual_fairfax_actions ADD COLUMN public_template_name text;
ALTER TABLE dual_tenant_timer_actions ADD COLUMN public_template_name text;
ALTER TABLE dual_tenant_reminder_actions ADD COLUMN public_template_name text;
ALTER TABLE dual_intake_actions ADD COLUMN public_template_name text;
ALTER TABLE dual_invitation_control_actions ADD COLUMN public_template_name text;
ALTER TABLE dual_payment_actions ADD COLUMN public_template_name text;
ALTER TABLE dual_integration_actions ADD COLUMN public_template_name text;
ALTER TABLE dual_tenant_closure_actions ADD COLUMN public_template_name text;

-- Retain every historical name and the unique, frozen assignment on the row.
ALTER TABLE dual_tenant_approval_steps
  DROP CONSTRAINT dual_tenant_approval_steps_check,
  ADD CONSTRAINT dual_tenant_approval_steps_template_name_format CHECK (
    native_template_name = 'signudoc-approval-' || envelope_id || '-step-' || step::text
    OR native_template_name ~ '^receipt-[0-9a-f]{32}$'
  );

ALTER TABLE dual_contract_items
  DROP CONSTRAINT dual_contract_items_template_name_check,
  ADD CONSTRAINT dual_contract_items_template_name_format
    CHECK (template_name ~ '^(sd-contract-item|receipt)-[0-9a-f]{32}$');

ALTER TABLE dual_tenant_withdrawals
  DROP CONSTRAINT dual_tenant_withdrawals_native_template_name_check,
  ADD CONSTRAINT dual_tenant_withdrawals_template_name_format
    CHECK (native_template_name ~ '^(sd-withdrawal|receipt)-[0-9a-f]{32}$');
