import { handleReviewWatchCron } from "@/lib/agent-reviews/runner";

export const maxDuration = 30;

export function GET(request: Request) {
  return handleReviewWatchCron(request);
}
