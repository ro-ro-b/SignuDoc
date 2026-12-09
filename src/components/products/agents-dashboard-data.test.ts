import assert from "node:assert/strict";
import test from "node:test";

import {
  groupAgentJobs,
  readAgentGrants,
  readAgentJobs,
  type AgentJob,
} from "./agents-dashboard-data.ts";

const workspaceId = "workspace_a";
const updatedAt = 1_797_000_000_000;

function job(
  id: number,
  status: AgentJob["status"],
  details?: Partial<AgentJob>,
) {
  return {
    jobId: `00000000-0000-4000-8000-${String(id).padStart(12, "0")}`,
    title: `Job ${String(id)}`,
    status,
    updatedAt: updatedAt - id,
    reviewStopped: false,
    ...details,
  };
}

test("job metrics count only live quote and delivery decisions as buyer attention", () => {
  const jobs = [
    job(1, "quoted"),
    job(2, "delivered", { review: true, reviewStopped: true }),
    job(3, "requested", { review: true }),
    job(4, "accepted"),
    job(5, "working"),
    job(6, "delivered"),
    job(7, "correction_requested"),
    job(8, "delivered", { review: true }),
    job(9, "requested"),
  ];
  const groups = groupAgentJobs(jobs);
  assert.deepEqual(
    groups.all.map((item) => item.jobId),
    jobs.map((item) => item.jobId),
  );
  assert.deepEqual(
    groups.attention.map((item) => item.presentation.action),
    ["Review quote", "Review delivery", "Review findings"],
  );
  assert.deepEqual(
    groups.waiting.map((item) => item.presentation.label),
    [
      "Awaiting review",
      "In progress",
      "Correction requested",
      "Awaiting quote",
    ],
  );
  assert.equal(groups.stopped[0].presentation.label, "Review stopped");
  assert.equal(groups.accepted[0].presentation.action, "View acceptance");
});

test("the dashboard rejects switched-workspace and malformed history responses", () => {
  const jobs = [job(1, "requested", { deadline: null, participant: null })];
  assert.deepEqual(readAgentJobs({ workspaceId, jobs }, workspaceId), jobs);
  assert.deepEqual(readAgentJobs({ workspaceId, jobs: [] }, workspaceId), []);
  assert.equal(readAgentJobs({ workspaceId, jobs }, "workspace_b"), null);
  assert.equal(readAgentJobs({ jobs }, workspaceId), null);
  assert.equal(
    readAgentJobs(
      { workspaceId, jobs: [{ ...jobs[0], status: "toString" }] },
      workspaceId,
    ),
    null,
  );
  assert.equal(
    readAgentJobs(
      { workspaceId, jobs: [{ ...jobs[0], updatedAt: 1e50 }] },
      workspaceId,
    ),
    null,
  );
});

test("connection counts come from the authenticated workspace grant records", () => {
  const grants = [
    {
      id: "connection-id",
      name: "Status assistant",
      scopes: ["workspace:read"],
      expiresAt: updatedAt + 60_000,
    },
  ];
  assert.deepEqual(
    readAgentGrants({ workspaceId, grants }, workspaceId),
    grants,
  );
  assert.deepEqual(
    readAgentGrants({ workspaceId, grants: [] }, workspaceId),
    [],
  );
  assert.equal(readAgentGrants({ workspaceId, grants }, "workspace_b"), null);
  assert.equal(
    readAgentGrants(
      { workspaceId, grants: [{ ...grants[0], scopes: ["forged"] }] },
      workspaceId,
    ),
    null,
  );
});
