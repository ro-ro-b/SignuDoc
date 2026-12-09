import type { DbExecutor } from "../db/connection.ts";

export async function copyApprovalAssignments(
  tx: DbExecutor,
  source: string,
  destination: string,
  at: number,
) {
  // Only the assignment travels. The template, mint, decision and receipt start fresh for each step.
  await tx.query(
    `INSERT INTO dual_tenant_approvals(envelope_id,workspace_id,policy,template_id,template_sha256,native_template_name,
         created_at,updated_at,approver_wallet_id,approver_member_id,approver_label,approval_route)
       SELECT $1,workspace_id,policy,template_id,template_sha256,
         'receipt-'||replace(gen_random_uuid()::text,'-',''),$3,$3,
         approver_wallet_id,approver_member_id,approver_label,approval_route FROM dual_tenant_approvals WHERE envelope_id=$2`,
    [destination, source, at],
  );
  await tx.query(
    `INSERT INTO dual_tenant_approval_steps(envelope_id,step,kind,approver_wallet_id,approver_member_id,approver_label,
         native_template_name,created_at,updated_at)
       SELECT $1,step,kind,approver_wallet_id,approver_member_id,approver_label,
         'receipt-'||replace(gen_random_uuid()::text,'-',''),
         $3,$3 FROM dual_tenant_approval_steps WHERE envelope_id=$2`,
    [destination, source, at],
  );
}
