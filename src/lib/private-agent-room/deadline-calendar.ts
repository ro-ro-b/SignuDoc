import type { WorkQueue } from "./work-queue.ts";

const calendarStamp = (time: number) =>
  new Date(time)
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\.\d{3}/, "");
const textValue = (value: string) =>
  value
    .replace(/\\/g, "\\\\")
    .replace(/\r\n?|\n/g, "\\n")
    .replace(/([,;])/g, "\\$1")
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f]/gu, "");

// iCalendar content lines fold at 75 octets, including continuation whitespace.
function fold(line: string) {
  let out = "",
    bytes = 0;
  const encoder = new TextEncoder();
  for (const ch of line) {
    const size = encoder.encode(ch).length;
    if (bytes + size > 75) {
      out += "\r\n ";
      bytes = 1;
    }
    out += ch;
    bytes += size;
  }
  return out;
}

export function deadlineCalendar(queue: WorkQueue, origin: string) {
  const lines = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//SignuDoc//Private job deadlines//EN",
    "CALSCALE:GREGORIAN",
  ];
  for (const { job, due } of queue.deadlines) {
    if (!due) continue;
    lines.push(
      "BEGIN:VEVENT",
      `UID:${job.jobId}@${new URL(origin).hostname}`,
      "DTSTAMP:" + calendarStamp(job.updatedAt),
      "LAST-MODIFIED:" + calendarStamp(job.updatedAt),
      due.allDay
        ? "DTSTART;VALUE=DATE:" + job.deadline!.replace(/-/g, "")
        : "DTSTART:" + calendarStamp(due.instant),
      "SUMMARY:" + textValue(job.title),
      "CLASS:PRIVATE",
      "TRANSP:TRANSPARENT",
      "URL:" + new URL("/agent-jobs/" + job.jobId, origin).href,
      "END:VEVENT",
    );
  }
  return lines.concat("END:VCALENDAR").map(fold).join("\r\n") + "\r\n";
}
