import test from "node:test";
import assert from "node:assert/strict";
import { HOSTED_BRANDING } from "../branding.ts";
import { invitationEmail, sendInvitationOnce } from "./mail.ts";
import type { EmailService } from "../services/email.ts";
import type { Pool } from "pg";
test("a recipient sees one reviewed invitation, and duplicate or ambiguous deliveries are held", async () => {
  const d = {
    sellerName: "Wattle <Studio>",
    sellerEmail: "wattle@example.test",
    title: "Museum catalogue",
    deadline: "2026-12-01",
    pricing: "paid" as const,
    request: "A",
    deliverable: "CSV",
    criteria: "Pass",
  };
  const msg = invitationEmail(
    "First Quote Studio",
    d,
    "https://example.test/job#invite=token",
    HOSTED_BRANDING,
  );
  assert.match(msg.htmlBody, /<!doctype html>/i);
  assert(msg.htmlBody.includes("Wattle &lt;Studio&gt;"));
  assert(!msg.htmlBody.includes("Wattle <Studio>"));
  assert.match(
    msg.htmlBody,
    /href="https:\/\/example\.test\/job#invite=token"/,
  );
  assert.match(
    msg.textBody,
    /View your private request: https:\/\/example\.test\/job#invite=token/,
  );
  assert.match(msg.htmlBody, /2026-12-01/);
  assert.equal(msg.to, d.sellerEmail);
  const rows = new Map<string, string>();
  let calls = 0;
  const db = {
    query: async (sql: string, [id, state]: string[]) => {
      if (sql.startsWith("insert")) {
        const ok = !rows.has(id);
        if (ok) rows.set(id, "sending");
        return { rowCount: ok ? 1 : 0 };
      }
      if (sql.startsWith("select")) return { rows: [{ status: rows.get(id) }] };
      rows.set(id, state);
      return { rowCount: 1 };
    },
  } as unknown as Pool;
  const svc = {
    send: async () => {
      calls++;
      return { accepted: [d.sellerEmail], rejected: [] };
    },
  } as unknown as EmailService;
  assert.equal(await sendInvitationOnce(db, svc, "a", msg), "accepted");
  assert.equal(await sendInvitationOnce(db, svc, "a", msg), "accepted");
  assert.equal(calls, 1);
  const ambiguous = {
    send: async () => {
      calls++;
      throw Error("provider timed out");
    },
  } as unknown as EmailService;
  assert.equal(await sendInvitationOnce(db, ambiguous, "b", msg), "pending");
  assert.equal(await sendInvitationOnce(db, svc, "b", msg), "pending");
  assert.equal(calls, 2);
});
