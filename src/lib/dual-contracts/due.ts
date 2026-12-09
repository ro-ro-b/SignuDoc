// When an obligation or renewal is due, for the server and the browser
// alike: plain calendar dates (YYYY-MM-DD), no time zones, no imports.

/** Open items due within this many days are "due soon". */
export const DUE_SOON_DAYS = 30;

const DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;
const DAY_MS = 24 * 60 * 60 * 1000;

/** Days since 1970-01-01 of a real calendar date (YYYY-MM-DD), or null. */
export function dayNumberOf(value: string): number | null {
  const match = DATE_PATTERN.exec(value);

  if (!match) {
    return null;
  }

  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
  const at = Date.UTC(year, month - 1, day);
  const date = new Date(at);

  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day
  ) {
    return null;
  }

  return Math.round(at / DAY_MS);
}

/** Today's calendar date at a UTC offset, as YYYY-MM-DD. */
export function calendarDateOf(nowMs: number, offsetMinutes = 0): string {
  return new Date(nowMs + offsetMinutes * 60 * 1000).toISOString().slice(0, 10);
}

/** The viewer's own calendar date, as YYYY-MM-DD. */
export function localCalendarDate(now: Date = new Date()): string {
  return `${String(now.getFullYear()).padStart(4, "0")}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
}

export type DueState = "closed" | "due_soon" | "overdue" | "upcoming";

/** Where an item stands against a calendar date (the viewer's own today). */
export function dueStateOf(
  item: { dueOn: string; status: "closed" | "open" },
  today: string,
): DueState {
  if (item.status === "closed") {
    return "closed";
  }

  const due = dayNumberOf(item.dueOn);
  const now = dayNumberOf(today);

  if (due === null || now === null) {
    return "upcoming";
  }

  if (due < now) {
    return "overdue";
  }

  return due - now <= DUE_SOON_DAYS ? "due_soon" : "upcoming";
}

/** Whole days from today to a due date: negative once it has passed. */
export function daysUntil(dueOn: string, today: string): number | null {
  const due = dayNumberOf(dueOn);
  const now = dayNumberOf(today);

  return due === null || now === null ? null : due - now;
}

const dueFormatter = new Intl.DateTimeFormat("en-US", {
  dateStyle: "medium",
  timeZone: "UTC",
});

/** A due date as people read it, the same in every time zone. */
export function formatDueOn(dueOn: string | null): string {
  const day = dueOn === null ? null : dayNumberOf(dueOn);

  return day === null ? "No date" : dueFormatter.format(new Date(day * DAY_MS));
}
