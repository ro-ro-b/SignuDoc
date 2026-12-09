# SignuDoc signing groups

Workspace agreement templates can assign 1–10 roles to contiguous signing groups. In **Save as template**, select **Signing groups** and enter a group number per role. Groups start at 1 and remain in role order with no gaps. `1, 1, 2` invites the first two roles together, then the third after both signatures have been recorded and read back on Dual. Reusing the template preserves its groups and gives each role a new guest.

Storage uses `mixed:1,1,2` in the existing routing columns. The frozen manifest commits that exact routing; every native issued, signed and completed snapshot additionally carries `routing_plan: "1,1,2"`. This additive public field is covered by the native action's `data_hash`, published by the agreement's own template, checked on exact object readback, and verified independently by the public verifier. Existing ordered and parallel records keep their original manifest and snapshot bytes.

Invitations for a group are activated in one envelope transaction. Each rests on the final native stage of the preceding group (or `issued` for group 1). Signatures may arrive in any order within the active group; native `signed_i` stages remain in role order. A later group cannot be activated until every earlier signature stage has been confirmed through exact native history readback. Email uses the existing durable outbox; uncertain delivery is never blindly retried.

Local fixture coverage uses real disposable Postgres with fictional Dual, email and users. It covers template save/reuse, `1,1,2` with role 2 signing first, missing native history holding later invitations, `1,2,2,3` with a later parallel group, native action history/order/digests, public verifier plan drift and invalid plans, and prior ordered/parallel behavior. This is local fixture evidence; no hosted browser or live test deployment acceptance is claimed.

Migration: `20261118230000_dual_tenant_mixed_routing.sql`. Existing values remain valid. Older application versions reject mixed routing and the added native field; mixed agreements require this version for continued processing. No rollback rewrites existing native records.
