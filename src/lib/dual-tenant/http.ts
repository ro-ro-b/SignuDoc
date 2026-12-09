import { SubmittedReceipt, receiptReadContext } from "./submitted-receipt.ts";
import { NextResponse } from "next/server";

import {
  assertSameOrigin,
  clientAddress,
  limitRequest,
  NO_STORE,
  readJsonObject,
  readSessionToken,
  sessionKey,
  workspaceErrorResponse,
} from "../dual-workspace/http.ts";
import { WorkspaceError } from "../dual-workspace/protocol.ts";
import type { LoadedSession } from "../dual-workspace/session.ts";
import { logRouteError } from "../security/logging.ts";
import { getRequestPathname } from "../security/request.ts";
import { MAX_UPLOAD_SIZE_BYTES } from "../types/domain.ts";
import { readLimitedBody } from "../utils/limited-body.ts";
import {
  senderPresence,
  viewerPresence,
  type SenderPresence,
  type ViewerPresence,
} from "./authority.ts";
import { approverPresence, type ApproverPresence } from "./approvers.ts";
import { requireTenantContext, type TenantContext } from "./context.ts";
import { TenantError } from "./protocol.ts";

// What every route of tenant sending shares: workspaces must be on, the
// sender must be signed in to their workspace (its organization comes from
// the session, never from the request), anything that changes state must
// come from this site's own pages, requests are rate limited per address and
// per session, and answers are never cached and never carry a secret.
//
// Reads are for the workspace's owner and for teammates Dual vouches for on
// that request; every change and upload is the owner's alone, except the
// one decision of a teammate an agreement names to approve it.

const MULTIPART_OVERHEAD_BYTES = 256 * 1024;

export function tenantErrorResponse(
  error: unknown,
  request: Request,
  category: string,
  context: TenantContext | null,
): Response {
  if (error instanceof SubmittedReceipt) {
    return NextResponse.json({ code: "native_receipt_pending", check: error.check },
      { headers: NO_STORE, status: 202 });
  }
  if (error instanceof TenantError) {
    return NextResponse.json(
      { code: error.code, error: error.message },
      { headers: NO_STORE, status: error.status },
    );
  }

  if (error instanceof WorkspaceError) {
    return workspaceErrorResponse(
      error,
      request,
      category,
      context?.workspace ?? null,
    );
  }

  logRouteError(error, {
    category,
    message: "Unexpected failure in a workspace agreement route.",
    path: getRequestPathname(request),
  });

  return NextResponse.json(
    {
      code: "internal",
      error: "Something went wrong. Nothing was sent twice; try again.",
    },
    { headers: NO_STORE, status: 500 },
  );
}

type RouteInput = {
  context: TenantContext;
  presence: SenderPresence<LoadedSession>;
};

type Limits = { read: number; write: number };

async function limited(
  request: Request,
  category: string,
  token: string | null,
  perMinute: number,
): Promise<Response | null> {
  return limitRequest(request, [
    {
      category: `${category}-ip`,
      key: [clientAddress(request)],
      limit: perMinute * 3,
      windowMs: 60 * 1000,
    },
    {
      category: `${category}-session`,
      key: [sessionKey(token)],
      limit: perMinute,
      windowMs: 60 * 1000,
    },
  ]);
}

/** A read of the workspace's agreements, by its owner or a proved member. */
export async function tenantRead(
  request: Request,
  options: {
    category: string;
    limits?: Partial<Limits>;
    run: (input: {
      context: TenantContext;
      presence: ViewerPresence<LoadedSession>;
    }) => Promise<Record<string, unknown> | Response>;
  },
): Promise<Response> {
  let context: TenantContext | null = null;

  try {
    context = requireTenantContext();

    const token = readSessionToken(request, context.workspace);
    const blocked = await limited(
      request,
      options.category,
      token,
      options.limits?.read ?? 60,
    );

    if (blocked) {
      return blocked;
    }

    const presence = await viewerPresence(context, token);
    const result = await options.run({ context, presence });

    return result instanceof Response
      ? result
      : NextResponse.json(result, { headers: NO_STORE });
  } catch (error) {
    return tenantErrorResponse(error, request, options.category, context);
  }
}

/** A read for the workspace's owner alone (a teammate is refused). */
export async function tenantOwnerRead(
  request: Request,
  options: {
    category: string;
    run: (input: RouteInput) => Promise<Record<string, unknown> | Response>;
  },
): Promise<Response> {
  let context: TenantContext | null = null;

  try {
    context = requireTenantContext();

    const token = readSessionToken(request, context.workspace);
    const blocked = await limited(request, options.category, token, 60);

    if (blocked) {
      return blocked;
    }

    const presence = await senderPresence(context, token);

    const result = await options.run({ context, presence });
    return result instanceof Response
      ? result
      : NextResponse.json(result, { headers: NO_STORE });
  } catch (error) {
    return tenantErrorResponse(error, request, options.category, context);
  }
}

/**
 * A decision by the teammate an agreement names to approve it, with their
 * own session, from this site's own pages, as JSON. Never the owner's, and
 * never any other change: only what the route itself does for that member.
 */
export async function tenantApproverWrite(
  request: Request,
  options: {
    category: string;
    receiptLookup?: boolean;
    maxBodyBytes?: number;
    run: (input: {
      body: Record<string, unknown>;
      context: TenantContext;
      presence: ApproverPresence;
    }) => Promise<Record<string, unknown>>;
  },
): Promise<Response> {
  let context: TenantContext | null = null;

  try {
    context = requireTenantContext();
    if (options.receiptLookup) context = receiptReadContext(context);
    assertSameOrigin(request);

    const body = await readJsonObject(request, options.maxBodyBytes);
    const token = readSessionToken(request, context.workspace);
    const blocked = await limited(request, options.category, token, 20);

    if (blocked) {
      return blocked;
    }

    const presence = await approverPresence(context, token);

    return NextResponse.json(await options.run({ body, context, presence }), {
      headers: NO_STORE,
    });
  } catch (error) {
    return tenantErrorResponse(error, request, options.category, context);
  }
}

/** A change by the signed-in sender, from this site's own pages, as JSON. */
export async function tenantWrite(
  request: Request,
  options: {
    category: string;
    receiptLookup?: boolean;
    limits?: Partial<Limits>;
    /** Larger than the usual 8 KB, for a route that takes more. */
    maxBodyBytes?: number;
    run: (
      input: RouteInput & { body: Record<string, unknown> },
    ) => Promise<Record<string, unknown> | Response>;
  },
): Promise<Response> {
  let context: TenantContext | null = null;

  try {
    context = requireTenantContext();
    if (options.receiptLookup) context = receiptReadContext(context);
    assertSameOrigin(request);

    const body = await readJsonObject(request, options.maxBodyBytes);
    const token = readSessionToken(request, context.workspace);
    const blocked = await limited(
      request,
      options.category,
      token,
      options.limits?.write ?? 20,
    );

    if (blocked) {
      return blocked;
    }

    const presence = await senderPresence(context, token);

    const result = await options.run({ body, context, presence });
    return result instanceof Response
      ? result
      : NextResponse.json(result, { headers: NO_STORE });
  } catch (error) {
    return tenantErrorResponse(error, request, options.category, context);
  }
}

/** A new draft: one PDF and its details, as multipart form data. */
export async function tenantUpload(
  request: Request,
  options: {
    category: string;
    run: (input: RouteInput & { form: FormData }) => Promise<Record<string, unknown>>;
  },
): Promise<Response> {
  let context: TenantContext | null = null;

  try {
    context = requireTenantContext();
    assertSameOrigin(request);

    const contentType = request.headers.get("content-type") ?? "";

    if (!contentType.toLowerCase().startsWith("multipart/form-data")) {
      throw new TenantError("invalid_request", "Send the PDF as a form.", 415);
    }

    const token = readSessionToken(request, context.workspace);
    const blocked = await limited(request, options.category, token, 10);

    if (blocked) {
      return blocked;
    }

    const presence = await senderPresence(context, token);
    const bytes = await readLimitedBody(
      request,
      MAX_UPLOAD_SIZE_BYTES + MULTIPART_OVERHEAD_BYTES,
    );

    if (!bytes) {
      throw new TenantError("invalid_request", "That PDF is too large.", 413);
    }

    let form: FormData;

    try {
      form = await new Response(bytes.slice().buffer as ArrayBuffer, {
        headers: { "content-type": contentType },
      }).formData();
    } catch {
      throw new TenantError("invalid_request", "That form could not be read.", 400);
    }

    return NextResponse.json(await options.run({ context, form, presence }), {
      headers: NO_STORE,
      status: 201,
    });
  } catch (error) {
    return tenantErrorResponse(error, request, options.category, context);
  }
}
