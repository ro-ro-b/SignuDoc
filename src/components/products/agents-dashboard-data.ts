import {
  statusLabels,
  type JobStatus,
} from "../../lib/private-agent-room/protocol.ts";
import {
  workspaceMcpScopes,
  type WorkspaceGrantSummary,
  type WorkspaceMcpScope,
} from "../../lib/product-mcp/grant-options.ts";

import { type AgentJob } from "../../lib/private-agent-room/work-queue.ts";
export {
  groupAgentJobs,
  type AgentJob,
  type JobFilter,
} from "../../lib/private-agent-room/work-queue.ts";

export const agentScopeLabels: Record<WorkspaceMcpScope, string> = {
  "workspace:read": "Read workspace",
  "workspace:operate": "Run workspace operations",
  "agreements:prepare": "Prepare agreement drafts",
  "documents:issue": "Issue files",
  "quotes:supply": "Submit supplier quote revisions",
  "jobs:dispatch": "Dispatch unpaid agent jobs",
  "jobs:review": "Review assigned agent jobs",
  "jobs:receipt": "Verify one completed review receipt",
  "jobs:flow-buyer": "Buy and verify one unpaid review",
  "jobs:flow-reviewer": "Sign and verify one assigned review",
  "documents:manage": "Replace and withdraw issued files",
};

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;
const isTimestamp = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(new Date(value).getTime());
const isJobStatus = (value: unknown): value is JobStatus =>
  typeof value === "string" && Object.hasOwn(statusLabels, value);
const isScope = (value: unknown): value is WorkspaceMcpScope =>
  workspaceMcpScopes.some((scope) => scope === value);

function isAgentJob(value: unknown): value is AgentJob {
  return (
    isRecord(value) &&
    typeof value.jobId === "string" &&
    uuid.test(value.jobId) &&
    typeof value.title === "string" &&
    isJobStatus(value.status) &&
    isTimestamp(value.updatedAt) &&
    (value.deadline == null || typeof value.deadline === "string") &&
    (value.participant == null ||
      typeof value.participant === "string") &&
    (value.openQuestions === undefined ||
      (typeof value.openQuestions === "number" &&
        Number.isSafeInteger(value.openQuestions) &&
        value.openQuestions >= 0)) &&
    typeof value.reviewStopped === "boolean" &&
    (value.review === undefined || value.review === true)
  );
}

function isAgentGrant(value: unknown): value is WorkspaceGrantSummary {
  return (
    isRecord(value) &&
    typeof value.id === "string" &&
    typeof value.name === "string" &&
    Array.isArray(value.scopes) &&
    value.scopes.every(isScope) &&
    isTimestamp(value.expiresAt)
  );
}

export function readAgentJobs(value: unknown, workspaceId: string) {
  return isRecord(value) &&
    value.workspaceId === workspaceId &&
    Array.isArray(value.jobs) &&
    value.jobs.every(isAgentJob)
    ? value.jobs
    : null;
}

export function readAgentGrants(value: unknown, workspaceId: string) {
  return isRecord(value) &&
    value.workspaceId === workspaceId &&
    Array.isArray(value.grants) &&
    value.grants.every(isAgentGrant)
    ? value.grants
    : null;
}
