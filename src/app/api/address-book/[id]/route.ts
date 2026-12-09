import { NextResponse } from "next/server";

import {
  AddressBookError,
  deleteAddressBookContact,
  updateAddressBookContact,
} from "@/lib/address-book";
import { requireVerifiedSenderSession } from "@/lib/auth/route-session";
import { getDb } from "@/lib/db/connection";
import { logRouteError, logSecurityEvent } from "@/lib/security/logging";
import {
  applyRateLimit,
  buildRateLimitKey,
} from "@/lib/security/route-controls";
import { getClientIpAddress, getRequestPathname } from "@/lib/security/request";
import { hasJsonBody, isSameOriginRequest } from "@/lib/security/same-origin";

const noStore = { "cache-control": "private, no-store" };

type ContactRouteContext = {
  params: Promise<{
    id: string;
  }>;
};

// One contact in the signed-in sender's address book. A contact of another
// account is answered exactly like one that does not exist.

async function authorizeChange(request: Request, { body }: { body: boolean }) {
  const sessionResult = await requireVerifiedSenderSession(request);

  if (sessionResult instanceof Response) {
    return sessionResult;
  }

  if (!isSameOriginRequest(request) || (body && !hasJsonBody(request))) {
    logSecurityEvent("warn", {
      category: "address_book_cross_site_refused",
      ipAddress: getClientIpAddress(request.headers),
      message:
        "Refused an address book change that did not come from this site.",
      path: getRequestPathname(request),
      userId: sessionResult.user.id,
    });

    return NextResponse.json(
      { error: "This request was not accepted." },
      { headers: noStore, status: 403 },
    );
  }

  const rateLimitResponse = await applyRateLimit({
    category: "address_book_write",
    key: buildRateLimitKey(["address-book-write", sessionResult.user.id]),
    limit: 120,
    request,
    userId: sessionResult.user.id,
    windowMs: 10 * 60 * 1000,
  });

  return rateLimitResponse ?? sessionResult;
}

function failure(
  error: unknown,
  request: Request,
  userId: string,
  action: string,
) {
  if (error instanceof AddressBookError) {
    return NextResponse.json(
      { error: error.message },
      { headers: noStore, status: error.statusCode },
    );
  }

  logRouteError(error, {
    category: `address_book_${action}_failure`,
    ipAddress: getClientIpAddress(request.headers),
    message: `Unexpected failure while trying to ${action} a contact.`,
    path: getRequestPathname(request),
    userId,
  });

  return NextResponse.json(
    { error: "The address book could not be changed. Please try again." },
    { headers: noStore, status: 500 },
  );
}

export async function PATCH(request: Request, context: ContactRouteContext) {
  const session = await authorizeChange(request, { body: true });

  if (session instanceof Response) {
    return session;
  }

  const { id } = await context.params;

  try {
    const contact = await updateAddressBookContact(
      session.user.id,
      id,
      await request.json().catch(() => null),
      getDb(),
    );

    return NextResponse.json({ contact }, { headers: noStore });
  } catch (error) {
    return failure(error, request, session.user.id, "update");
  }
}

export async function DELETE(request: Request, context: ContactRouteContext) {
  const session = await authorizeChange(request, { body: false });

  if (session instanceof Response) {
    return session;
  }

  const { id } = await context.params;

  try {
    await deleteAddressBookContact(session.user.id, id, getDb());

    return NextResponse.json({ deletedContactId: id }, { headers: noStore });
  } catch (error) {
    return failure(error, request, session.user.id, "delete");
  }
}
