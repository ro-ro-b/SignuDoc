import { jobRoomSections } from "./review.ts";
import type { JobStatus } from "./protocol.ts";

export type AgentJob = {
  jobId: string;
  title: string;
  status: JobStatus;
  updatedAt: number;
  deadline?: string | null;
  participant?: string | null;
  openQuestions?: number;
  review?: true;
  reviewStopped: boolean;
};

export type JobFilter =
  "all" | "attention" | "waiting" | "accepted" | "stopped";
type JobPresentation = {
  group: Exclude<JobFilter, "all">;
  label: string;
  tone: "accent" | "neutral" | "success" | "warning";
  action: string;
};

const jobPresentation = {
  requested: {
    group: "waiting",
    label: "Awaiting quote",
    tone: "neutral",
    action: "Open job",
  },
  quoted: {
    group: "attention",
    label: "Quote to review",
    tone: "warning",
    action: "Review quote",
  },
  working: {
    group: "waiting",
    label: "In progress",
    tone: "accent",
    action: "Open job",
  },
  delivered: {
    group: "attention",
    label: "Delivery to review",
    tone: "warning",
    action: "Review delivery",
  },
  correction_requested: {
    group: "waiting",
    label: "Correction requested",
    tone: "accent",
    action: "Open job",
  },
  accepted: {
    group: "accepted",
    label: "Accepted",
    tone: "success",
    action: "View acceptance",
  },
} as const satisfies Record<JobStatus, JobPresentation>;

export function presentAgentJob(job: AgentJob): JobPresentation {
  if (job.reviewStopped) {
    return {
      group: "stopped",
      label: "Review stopped",
      tone: "neutral",
      action: "Open job",
    };
  }
  if (
    (job.openQuestions ?? 0) > 0 &&
    job.status !== "accepted" &&
    job.status !== "quoted" &&
    job.status !== "delivered"
  ) {
    return {
      group: "attention",
      label: "Question to answer",
      action: "Answer question",
      tone: "warning",
    };
  }
  const presentation = jobPresentation[job.status];
  if (job.review && job.status === "requested") {
    return { ...presentation, label: "Awaiting review" };
  }
  if (job.review && job.status === "delivered") {
    return {
      ...presentation,
      label: "Findings to review",
      action: "Review findings",
    };
  }
  return presentation;
}

type PresentedJob = AgentJob & { presentation: JobPresentation };

export function groupAgentJobs(jobs: readonly AgentJob[]) {
  const groups: Record<JobFilter, PresentedJob[]> = {
    all: [],
    attention: [],
    waiting: [],
    accepted: [],
    stopped: [],
  };
  for (const job of jobs) {
    const presentation = presentAgentJob(job);
    const item = { ...job, presentation };
    groups.all.push(item);
    groups[presentation.group].push(item);
  }
  return groups;
}

const dayMs = 86_400_000;

export function deadlineInfo(value: string | null | undefined, now: number) {
  if (!value) return null;
  const instant = Date.parse(value);
  if (!Number.isFinite(instant)) return null;
  const allDay = /^\d{4}-\d{2}-\d{2}$/.test(value);
  const days = Math.floor(instant / dayMs) - Math.floor(now / dayMs);
  const past = allDay ? days < 0 : instant < now;
  const label = past
    ? "Past due"
    : days === 0
      ? "Due today"
      : days === 1
        ? "Due tomorrow"
        : "Upcoming";
  return { instant, allDay, past, days, label };
}

export function agentActionPath(job: AgentJob) {
  const root = "/agent-jobs/" + job.jobId;
  if (job.reviewStopped || job.status === "accepted") return root;
  if (job.status === "quoted") return root + "#" + jobRoomSections.quote;
  if (job.status === "delivered") return root + "#" + jobRoomSections.delivery;
  if (job.openQuestions) return root + "#" + jobRoomSections.questions;
  return root;
}

export function agentWorkQueue(jobs: readonly AgentJob[], now: number) {
  const open = jobs
    .filter((job) => job.status !== "accepted" && !job.reviewStopped)
    .map((job) => ({
      job,
      presentation: presentAgentJob(job),
      due: deadlineInfo(job.deadline, now),
    }))
    .sort(
      (a, b) =>
        (a.due?.instant ?? Infinity) - (b.due?.instant ?? Infinity) ||
        a.job.updatedAt - b.job.updatedAt ||
        a.job.jobId.localeCompare(b.job.jobId),
    );
  const decisions = open.filter(
    (row) => row.presentation.group === "attention",
  );
  const waiting = open.filter((row) => row.presentation.group === "waiting");
  return {
    open,
    decisions,
    waiting,
    deadlines: open.filter((row) => row.due !== null),
    pastDue: open.filter((row) => row.due?.past).length,
    unanswered: open.reduce(
      (sum, row) => sum + (row.job.openQuestions ?? 0),
      0,
    ),
  };
}

export type WorkQueue = ReturnType<typeof agentWorkQueue>;

// A date-only deadline is a calendar date. Timestamp deadlines retain their instant.
export function displayDeadline(value: string) {
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return "Deadline unavailable";
  return date.toLocaleDateString("en-AU", {
    day: "numeric",
    month: "short",
    year: "numeric",
    timeZone: "UTC",
    ...(value.includes("T")
      ? { hour: "2-digit", minute: "2-digit", timeZoneName: "short" }
      : {}),
  });
}

export function privateBriefing(queue: WorkQueue, origin: string, now: number) {
  const lines = [
    "Private job briefing · SignuDoc",
    new Date(now).toISOString(),
    `${queue.open.length} open · ${queue.decisions.length} need your action · ${queue.pastDue} past due`,
  ];
  for (const [label, rows] of [
    ["Needs your action", queue.decisions],
    ["Awaiting others", queue.waiting],
  ] as const) {
    lines.push("", label);
    if (!rows.length) lines.push("None");
    for (const { job, presentation, due } of rows) {
      const singleLine = (s: string) => s.replace(/\s+/g, " ").trim();
      lines.push(
        `• ${singleLine(job.title)} — ${presentation.label}` +
          (job.participant ? ` · ${singleLine(job.participant)}` : "") +
          (due && job.deadline
            ? ` · ${due.label}, ${displayDeadline(job.deadline)}`
            : "") +
          (job.openQuestions ? ` · ${job.openQuestions} unanswered` : ""),
        new URL(agentActionPath(job), origin).href,
      );
    }
  }
  return lines.join("\n");
}
