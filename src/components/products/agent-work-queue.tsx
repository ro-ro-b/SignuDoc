"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { ArrowUpRight, CalendarDays, ClipboardCopy } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  type AgentJob,
  agentWorkQueue,
  agentActionPath,
  displayDeadline,
  privateBriefing,
} from "@/lib/private-agent-room/work-queue";
import { deadlineCalendar } from "@/lib/private-agent-room/deadline-calendar";
import dashboard from "@/components/workspace/workspace-dashboard.module.css";

const tabs = [
  ["priorities", "Next actions"],
  ["deadlines", "Deadlines"],
] as const;

export function AgentWorkQueue({ jobs }: { jobs: AgentJob[] }) {
  const [view, setView] = useState<"priorities" | "deadlines">("priorities");
  const [limit, setLimit] = useState(3);
  const [notice, setNotice] = useState("");
  const [manualCopy, setManualCopy] = useState("");
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const tick = window.setInterval(() => setNow(Date.now()), 60_000);
    return () => window.clearInterval(tick);
  }, []);
  const queue = agentWorkQueue(jobs, now);
  const ordered =
    view === "deadlines"
      ? queue.deadlines
      : [...queue.decisions, ...queue.waiting];

  async function copyBriefing() {
    const text = privateBriefing(queue, window.location.origin, now);
    try {
      await navigator.clipboard.writeText(text);
      setManualCopy("");
      setNotice("Private briefing copied.");
    } catch {
      setManualCopy(text);
      setNotice("Select and copy the briefing below.");
    }
  }

  function downloadCalendar() {
    const contents = deadlineCalendar(queue, window.location.origin);
    const url = URL.createObjectURL(
      new Blob([contents], { type: "text/calendar;charset=utf-8" }),
    );
    const link = document.createElement("a");
    link.href = url;
    link.download = "signudoc-private-job-deadlines.ics";
    link.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    setNotice(
      "Calendar file prepared with open job titles, deadlines and private room links.",
    );
  }

  if (!jobs.length) return null;
  return (
    <section className={dashboard.card} aria-labelledby="agent-queue-title">
      <div className="flex flex-wrap items-start justify-between gap-3 border-b border-(--line) px-5 py-4">
        <div>
          <h2 id="agent-queue-title" className="text-xl tracking-tight">
            Work queue
          </h2>
          <p className="mt-1 text-sm text-(--secondary)">
            {queue.decisions.length
              ? `${queue.decisions.length} ${queue.decisions.length === 1 ? "job needs" : "jobs need"} your action.`
              : "You’re up to date on decisions."}{" "}
            {queue.pastDue > 0 &&
              `${queue.pastDue} open ${queue.pastDue === 1 ? "job is" : "jobs are"} past due.`}
          </p>
        </div>
        <div
          role="group"
          aria-label="Work queue view"
          className="flex max-w-full flex-wrap items-center gap-1 rounded-xl bg-(--surface) p-1"
        >
          {tabs.map(([id, label]) => (
            <button
              key={id}
              type="button"
              aria-pressed={view === id}
              onClick={() => {
                setView(id);
                setLimit(3);
              }}
              className="min-h-9 rounded-lg px-3 text-sm font-semibold text-(--secondary) aria-pressed:bg-(--paper) aria-pressed:text-(--accent-ink) aria-pressed:shadow-sm"
            >
              {label}
            </button>
          ))}
        </div>
      </div>
      {ordered.length > 0 ? (
        <ul className="divide-y divide-(--line)">
          {ordered.slice(0, limit).map(({ job, presentation, due }) => (
            <li key={job.jobId}>
              <Link
                href={agentActionPath(job)}
                prefetch={false}
                className="flex items-center justify-between gap-3 px-5 py-3 hover:bg-(--surface)"
              >
                <span className="min-w-0">
                  <strong className="block wrap-anywhere text-sm">
                    {job.title}
                  </strong>
                  <span className="mt-1 block wrap-anywhere text-xs text-(--secondary)">
                    {job.participant && <>{job.participant} · </>}
                    {presentation.label}
                    {Boolean(job.openQuestions) &&
                      ` · ${job.openQuestions} unanswered`}
                  </span>
                </span>
                <span className="flex shrink-0 items-center gap-2">
                  {due && job.deadline && (
                    <span className="text-right text-xs">
                      <strong
                        className={
                          due.past ? "text-(--warning)" : "text-(--secondary)"
                        }
                      >
                        {due.label}
                      </strong>
                      <time
                        className="mt-0.5 block text-(--secondary)"
                        dateTime={job.deadline}
                      >
                        {displayDeadline(job.deadline)}
                      </time>
                    </span>
                  )}
                  <ArrowUpRight aria-hidden="true" size={15} />
                </span>
              </Link>
            </li>
          ))}
        </ul>
      ) : (
        <p className="px-5 py-4 text-sm text-(--secondary)">
          {queue.open.length
            ? "No deadlines recorded for open jobs."
            : "All jobs are closed. Accepted and stopped jobs are in the history below."}
        </p>
      )}
      {ordered.length > limit && (
        <button
          type="button"
          className="mx-5 mb-3 text-sm font-bold text-(--accent-ink)"
          onClick={() => setLimit(limit + 10)}
        >
          Show more open jobs
        </button>
      )}
      {queue.open.length > 0 && (
        <div className="flex flex-wrap items-center gap-2 border-t border-(--line) px-5 py-3">
          <Button
            type="button"
            size="sm"
            variant="outline"
            onClick={copyBriefing}
          >
            <ClipboardCopy aria-hidden="true" />
            Copy private briefing
          </Button>
          {queue.deadlines.length > 0 && (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              onClick={downloadCalendar}
            >
              <CalendarDays aria-hidden="true" />
              Export deadlines (.ics)
            </Button>
          )}
        </div>
      )}
      {notice && (
        <p role="status" className="px-5 pb-3 text-xs text-(--secondary)">
          {notice}
        </p>
      )}
      {manualCopy && (
        <textarea
          readOnly
          aria-label="Private job briefing"
          className="field-input mx-5 mb-3 max-w-[90%]"
          rows={5}
          onFocus={(event) => event.target.select()}
          value={manualCopy}
        />
      )}
    </section>
  );
}
