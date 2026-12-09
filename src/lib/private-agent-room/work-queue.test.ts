import assert from "node:assert/strict";
import test from "node:test";
import {
  agentWorkQueue,
  agentActionPath,
  deadlineInfo,
  privateBriefing,
  type AgentJob,
} from "./work-queue.ts";
import { deadlineCalendar } from "./deadline-calendar.ts";

const now = Date.parse("2026-12-01T13:00:00Z");
const origin = "https://agents.example";
function record(
  n: number,
  status: AgentJob["status"],
  deadline?: string,
  extra?: Partial<AgentJob>,
): AgentJob {
  return {
    jobId: `00000000-0000-4000-9000-${String(n).padStart(12, "0")}`,
    title: `Job ${n}`,
    status,
    deadline,
    updatedAt: now - n,
    reviewStopped: false,
    ...extra,
  };
}
test("the buyer queue reconciles questions, quotes and deliveries independently from deadlines", () => {
  const jobs = [
    record(1, "working", "2026-12-02", { openQuestions: 2 }),
    record(2, "accepted", "2020-01-01", { openQuestions: 1 }),
    record(3, "requested", "2026-11-30"),
    record(4, "delivered", "2026-11-29", { review: true, reviewStopped: true }),
    record(5, "quoted"),
    record(6, "delivered", "2026-12-01", { review: true, openQuestions: 1 }),
  ];
  const result = agentWorkQueue(jobs, now);
  assert.deepEqual(
    result.decisions.map((item) => item.presentation.action),
    ["Review findings", "Answer question", "Review quote"],
  );
  assert.equal(agentActionPath(jobs[0]), "/agent-jobs/" + jobs[0].jobId + "#job-questions");
  assert.equal(agentActionPath(jobs[5]), "/agent-jobs/" + jobs[5].jobId + "#job-delivery");
  assert.equal(result.pastDue, 1);
  assert.equal(result.unanswered, 3);
  assert.equal(result.waiting[0].job.jobId, jobs[2].jobId);
  assert.equal(result.deadlines.length, 3);
  assert.equal(result.open.length, 4);
  const brief = privateBriefing(result, origin, now);
  assert.match(brief, /4 open · 3 need your action · 1 past due/);
  assert.ok(!brief.includes(jobs[1].jobId));
});
test("date-only deadlines last to the end of the UTC day and timed deadlines use the supplied offset", () => {
  assert.equal(deadlineInfo("2026-12-01", now)?.past, false);
  assert.equal(deadlineInfo("2026-12-01T23:58:00+11:00", now)?.past, true);
  assert.equal(deadlineInfo("2026-12-02T00:01:00+11:00", now)?.past, false);
  assert.equal(deadlineInfo("unknown", now), null);
});
test("calendar export includes only open dated jobs, folds Unicode safely and escapes title text", () => {
  const title = "Review, confirm; 🏠".repeat(15) + "\r\nATTENDEE:bad";
  const jobs = [
    record(1, "working", "2026-12-01", { title }),
    record(2, "requested", "2026-12-01T20:30:00+11:00"),
    record(3, "accepted", "2026-12-01"),
    record(4, "requested"),
  ];
  const calendar = deadlineCalendar(agentWorkQueue(jobs, now), origin);
  assert.ok(
    calendar.split("\r\n").every((line) => Buffer.byteLength(line) <= 75),
  );
  const unfolded = calendar.replaceAll("\r\n ", "");
  assert.match(unfolded, /DTSTART;VALUE=DATE:20261201/);
  assert.match(unfolded, /DTSTART:20261201T093000Z/);
  assert.match(unfolded, /Review\\, confirm\\; 🏠/);
  assert.equal(unfolded.split("BEGIN:VEVENT").length, 3);
  assert.ok(!unfolded.includes("\r\nATTENDEE:"));
  assert.ok(!unfolded.includes(jobs[2].jobId));
  assert.ok(unfolded.includes("CLASS:PRIVATE"));
});
