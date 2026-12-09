import type { RequestDraft } from "../../../scripts/agent-private-jobs/request-draft.mjs";
const weekdays = [
  "sunday",
  "monday",
  "tuesday",
  "wednesday",
  "thursday",
  "friday",
  "saturday",
];
export const blankRequest: RequestDraft = {
  title: "",
  request: "",
  sellerName: "",
  sellerEmail: "",
  deliverable: "",
  criteria: "",
  deadline: "",
  pricing: "paid",
  workflow: undefined,
};
export function deliveryDatePassed(date: string, now = Date.now()) {
  return Date.parse(date + "T23:59:59.999Z") < now;
}
function calendarDate(date: Date) {
  return [
    date.getFullYear().toString(),
    String(date.getMonth() + 1).padStart(2, "0"),
    String(date.getDate()).padStart(2, "0"),
  ].join("-");
}
/** Suggest editable details from the plain request. Keep the original wording for review. */
export function suggestDetails(
  draft: RequestDraft,
  now = new Date(),
): RequestDraft {
  const input = draft.request.trim();
  const ask = /^ask\s+(.{1,120}?)\s+to\s+([\s\S]+)$/i.exec(input);
  const task = (ask?.[2] ?? input).replace(
    /^(?:give (?:me |us )?a quote (?:on|for)|quote (?:on|for))\s+/i,
    "",
  );
  const due =
    /\s+by\s+(?:(this|next)\s+)?(monday|tuesday|wednesday|thursday|friday|saturday|sunday|tomorrow|\d{4}-\d{2}-\d{2})[.!]?$/i.exec(
      task,
    );
  const plain = task
    .slice(0, due?.index ?? task.length)
    .trim()
    .replace(/[.!]$/, "");
  const title = plain.charAt(0).toUpperCase() + plain.slice(1);
  let date = "";
  if (due) {
    const day = due[2].toLowerCase();
    if (/^\d/.test(day)) date = day;
    else {
      const when = new Date(now);
      const target = (weekdays.indexOf(day) + 6) % 7,
        today = (now.getDay() + 6) % 7;
      const delta =
        day === "tomorrow"
          ? 1
          : due[1]?.toLowerCase() === "next"
            ? 7 + target - today
            : (target - today + 7) % 7;
      when.setDate(now.getDate() + delta);
      date = calendarDate(when);
    }
  }
  return {
    ...draft,
    request: input,
    sellerName: draft.sellerName || ask?.[1]?.trim() || "",
    title: draft.title || title.slice(0, 160),
    deadline: draft.deadline || date,
  };
}
