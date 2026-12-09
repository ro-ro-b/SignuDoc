import type { NextResponse } from "next/server";

import type { FlowResult } from "./flow.ts";
import {
  assertSameOrigin,
  limitRequest,
  readJsonObject,
  readSessionToken,
  rejectAutomated,
  requireWorkspaceContext,
  workspaceErrorResponse,
  workspaceJson,
} from "./http.ts";
import type { WorkspaceContext } from "./session.ts";

// The shape every workspace route shares, so that none of them can forget
// the mode, the same-origin rule, the JSON-only body, the bot check or the
// rate limit.

type LimitRule = Parameters<typeof limitRequest>[1][number];

type MutationInput = {
  body: Record<string, unknown>;
  context: WorkspaceContext;
  request: Request;
  token: string | null;
};

export async function mutationRoute(
  request: Request,
  options: {
    /** Creates accounts or causes Dual to send email. */
    botCheck?: boolean;
    category: string;
    limits: (input: MutationInput) => LimitRule[];
    run: (
      input: MutationInput,
    ) => Promise<
      | FlowResult
      | { body: Record<string, unknown>; session?: FlowResult["session"] }
    >;
  },
): Promise<NextResponse | Response> {
  let context: WorkspaceContext | null = null;

  try {
    context = requireWorkspaceContext();
    assertSameOrigin(request);

    if (options.botCheck) {
      const blocked = await rejectAutomated(request);

      if (blocked) {
        return blocked;
      }
    }

    const body = await readJsonObject(request);
    const token = readSessionToken(request, context);
    const input = { body, context, request, token };
    const limited = await limitRequest(request, options.limits(input));

    if (limited) {
      return limited;
    }

    const result = await options.run(input);

    if ("view" in result) {
      return workspaceJson(
        context,
        request,
        { view: result.view },
        result.session,
      );
    }

    return workspaceJson(context, request, result.body, result.session);
  } catch (error) {
    return workspaceErrorResponse(error, request, options.category, context);
  }
}

export async function readRoute(
  request: Request,
  options: {
    category: string;
    limits: (input: {
      context: WorkspaceContext;
      token: string | null;
    }) => LimitRule[];
    run: (input: {
      context: WorkspaceContext;
      token: string | null;
    }) => Promise<FlowResult | { body: Record<string, unknown> }>;
  },
): Promise<NextResponse | Response> {
  let context: WorkspaceContext | null = null;

  try {
    context = requireWorkspaceContext();

    const token = readSessionToken(request, context);
    const limited = await limitRequest(
      request,
      options.limits({ context, token }),
    );

    if (limited) {
      return limited;
    }

    const result = await options.run({ context, token });

    if ("view" in result) {
      return workspaceJson(
        context,
        request,
        { view: result.view },
        result.session,
      );
    }

    return workspaceJson(context, request, result.body, undefined);
  } catch (error) {
    return workspaceErrorResponse(error, request, options.category, context);
  }
}
