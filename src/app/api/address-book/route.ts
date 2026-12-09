import { NextResponse } from "next/server";
import { ZodError } from "zod";

import {
  AddressBookError,
  createAddressBookContact,
  listAddressBookContacts,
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

// The signed-in sender's own address book. GET lists or searches it;
// POST saves one person to it, only ever because the sender asked.

export async function GET(request: Request) {
  const sessionResult = await requireVerifiedSenderSession(request);

  if (sessionResult instanceof Response) {
    return sessionResult;
  }

  const url = new URL(request.url);

  try {
    const page = await listAddressBookContacts(
      sessionResult.user.id,
      {
        limit: url.searchParams.get("limit") ?? undefined,
        offset: url.searchParams.get("offset") ?? undefined,
        search: url.searchParams.get("search") ?? undefined,
      },
      getDb(),
    );

    return NextResponse.json(page, { headers: noStore });
  } catch (error) {
    if (error instanceof ZodError) {
      return NextResponse.json(
        { error: "Invalid address book request." },
        { headers: noStore, status: 400 },
      );
    }

    logRouteError(error, {
      category: "address_book_list_failure",
      ipAddress: getClientIpAddress(request.headers),
      message: "Unexpected failure while reading an address book.",
      path: getRequestPathname(request),
      userId: sessionResult.user.id,
    });

    return NextResponse.json(
      { error: "Your address book could not be read. Please try again." },
      { headers: noStore, status: 500 },
    );
  }
}

export async function POST(request: Request) {
  const sessionResult = await requireVerifiedSenderSession(request);

  if (sessionResult instanceof Response) {
    return sessionResult;
  }

  const session = sessionResult;

  if (!isSameOriginRequest(request) || !hasJsonBody(request)) {
    logSecurityEvent("warn", {
      category: "address_book_cross_site_refused",
      ipAddress: getClientIpAddress(request.headers),
      message:
        "Refused an address book change that did not come from this site.",
      path: getRequestPathname(request),
      userId: session.user.id,
    });

    return NextResponse.json(
      { error: "This request was not accepted." },
      { headers: noStore, status: 403 },
    );
  }

  const rateLimitResponse = await applyRateLimit({
    category: "address_book_write",
    key: buildRateLimitKey(["address-book-write", session.user.id]),
    limit: 120,
    request,
    userId: session.user.id,
    windowMs: 10 * 60 * 1000,
  });

  if (rateLimitResponse) {
    return rateLimitResponse;
  }

  try {
    const contact = await createAddressBookContact(
      session.user.id,
      await request.json().catch(() => null),
      getDb(),
    );

    return NextResponse.json({ contact }, { headers: noStore, status: 201 });
  } catch (error) {
    if (error instanceof AddressBookError) {
      return NextResponse.json(
        { error: error.message },
        { headers: noStore, status: error.statusCode },
      );
    }

    logRouteError(error, {
      category: "address_book_create_failure",
      ipAddress: getClientIpAddress(request.headers),
      message: "Unexpected failure while saving a contact.",
      path: getRequestPathname(request),
      userId: session.user.id,
    });

    return NextResponse.json(
      { error: "The contact could not be saved. Please try again." },
      { headers: noStore, status: 500 },
    );
  }
}
