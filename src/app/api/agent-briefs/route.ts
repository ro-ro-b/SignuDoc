import { NextResponse } from "next/server";
import {
  appendBriefEvent,
  BriefRequestError,
  briefsEnabled,
  readBrief,
  type BriefEvent,
} from "@/lib/agent-briefs/store";
import {
  clientAddress,
  limitRequest,
  NO_STORE,
  readJsonObject,
} from "@/lib/dual-workspace/http";
import { WorkspaceError } from "@/lib/dual-workspace/protocol";

export const dynamic = "force-dynamic";
const reply = (body: unknown, status: number = 200) =>
  NextResponse.json(body, { status, headers: NO_STORE });
function failure(error: unknown) {
  if (error instanceof BriefRequestError || error instanceof WorkspaceError)
    return reply({ error: error.message }, error.status);
  return reply(
    {
      error:
        "The Sandbox could not read the brief. Check its current status before retrying.",
    },
    503,
  );
}

export async function GET(request: Request) {
  if (!briefsEnabled())
    return reply({ error: "The agent Sandbox is unavailable." }, 404);
  try {
    return reply({
      job: await readBrief(new URL(request.url).searchParams.get("id") ?? ""),
    });
  } catch (error) {
    return failure(error);
  }
}

export async function POST(request: Request) {
  if (!briefsEnabled())
    return reply({ error: "The agent Sandbox is unavailable." }, 404);
  try {
    const body = await readJsonObject(request, 128 * 1024);
    if (
      Object.keys(body).length !== 1 ||
      !body.event ||
      typeof body.event !== "object" ||
      Array.isArray(body.event)
    ) {
      return reply({ error: "Submit one signed event." }, 400);
    }
    const event = body.event as BriefEvent;
    const ip = clientAddress(request) || "unattributed";
    const limited = await limitRequest(request, [
      { category: "agent-brief-event", key: [ip], limit: 60, windowMs: 60000 },
      ...(event.type === "brief"
        ? [
            {
              category: "agent-brief-publish",
              key: [ip],
              limit: 12,
              windowMs: 3600000,
            },
          ]
        : []),
    ]);
    if (limited) return limited;
    return reply({ job: await appendBriefEvent(event) });
  } catch (error) {
    return failure(error);
  }
}
