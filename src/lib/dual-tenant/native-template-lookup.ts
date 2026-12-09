import { callDual, type DualOutcome } from "../dual-workspace/client.ts";
import { type SenderPresence, withSession } from "./authority.ts";
import type { TenantContext } from "./context.ts";
import { parseTemplate, type TenantTemplateRead } from "./contract.ts";
import { DUAL_ID_PATTERN } from "./protocol.ts";

type MatchResult = { matches: TenantTemplateRead[] | null; detail: string };
type Row = { id: string; name: string };
type Page = { rows: Row[]; next: string; total: number | null };
const PAGE_LIMIT = 25;
const MAX_PAGES = 20;
class LookupProblem extends Error {}
const hold = (detail: string): never => {
  throw new LookupProblem(detail);
};
const reason = (error: unknown) =>
  error instanceof LookupProblem
    ? error.message
    : "Unreadable authenticated template response";
const object = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const statusOf = (o: DualOutcome) =>
  `${o.kind}, HTTP ${o.status ?? "unavailable"}`;
const scopeMatches = (row: Record<string, unknown>, org: string) =>
  [row.org_id, row.organization_id].every(
    (id) => id === undefined || id === org,
  );

// The SDK specifies {templates, next?}. A continuation is opaque, never a URL
// to fetch. Do not infer a terminal page from its length or silently truncate
// an unfamiliar response that explicitly advertises further results.
function pageOf(body: unknown, limit: number, org: string): Page {
  if (
    !object(body) ||
    !Array.isArray(body.templates) ||
    body.templates.length > limit ||
    !scopeMatches(body, org)
  )
    return hold("Invalid organization template page");
  const next = body.next ?? "";
  if (
    typeof next !== "string" ||
    next.length > 4096 ||
    /[\x00-\x1f\x7f]/.test(next)
  )
    return hold("Invalid template continuation");
  let total: number | null = null;
  for (const meta of [body, body.pagination, body.meta]) {
    if (meta === undefined || meta === null) continue;
    if (!object(meta)) return hold("Invalid template pagination metadata");
    // Page numbers/links/offsets are not continuations in the Dual contract.
    if (
      [
        "next_page",
        "nextPage",
        "total_pages",
        "totalPages",
        "page_count",
        "offset",
        "paging",
        "pageInfo",
        "links",
      ].some((key) => meta[key] != null)
    )
      return hold("Unsupported template pagination metadata");
    for (const token of [meta.next, meta.next_cursor, meta.nextCursor]) {
      if (token != null && token !== next)
        return hold("Conflicting template continuations");
    }
    for (const more of [
      meta.more,
      meta.has_more,
      meta.hasMore,
      meta.hasNextPage,
    ]) {
      if (more !== undefined && more !== Boolean(next))
        return hold("Inconsistent template continuation flag");
    }
    for (const count of [meta.total, meta.total_count]) {
      if (count === undefined) continue;
      if (
        typeof count !== "number" ||
        !Number.isSafeInteger(count) ||
        count < 0 ||
        (total !== null && total !== count)
      )
        return hold("Inconsistent template inventory count");
      total = count;
    }
  }
  const rows = body.templates.map((v: unknown) => {
    if (
      !object(v) ||
      !scopeMatches(v, org) ||
      typeof v.id !== "string" ||
      !DUAL_ID_PATTERN.test(v.id) ||
      typeof v.name !== "string" ||
      !v.name.length ||
      v.name.length > 500
    )
      return hold("Invalid template identity or organization");
    return { id: v.id, name: v.name };
  });
  if (next && rows.length === 0)
    return hold("Empty template page with a continuation");
  return { rows, next, total };
}

async function inventory(
  context: TenantContext,
  presence: SenderPresence,
  name: string,
  limit: number,
) {
  const rows: Row[] = [],
    seen = new Set<string>(),
    org = presence.workspace.organizationId;
  let next = "",
    total: number | null = null,
    match: Row | null = null;
  for (let n = 0; n < MAX_PAGES; n++) {
    const credential = presence.access.credential();
    if (credential.organizationId !== org)
      return hold("The active template organization changed");
    const result = await callDual(
      "listTemplates",
      {
        credential,
        query: {
          limit: String(limit),
          order: "asc",
          org_id: org,
          ...(next ? { next } : {}),
        },
      },
      context.workspace.transport,
    );
    if (result.kind !== "ok")
      return hold(
        `Template inventory page ${n + 1} unavailable (${statusOf(result)})`,
      );
    const page = pageOf(result.json, limit, org);
    if (n === 0) total = page.total;
    if (page.total !== total)
      return hold("Template inventory count changed between pages");
    for (const row of page.rows) {
      const previous = rows.at(-1);
      // With no sortBy, Dual documents identifier ordering and an identifier
      // tie-breaker. Ascending traversal also keeps existing IDs behind us.
      if (previous && row.id <= previous.id)
        return hold("Repeated or out-of-order template identifiers");
      if (row.name === name) {
        if (match) return hold("Multiple templates have the exact policy name");
        match = row;
      }
      rows.push(row);
    }
    if (
      total !== null &&
      (rows.length > total ||
        (page.next ? rows.length >= total : rows.length !== total))
    )
      return hold("The template inventory is incomplete");
    if (!page.next) return { rows, match, pages: n + 1 };
    if (seen.has(page.next)) return hold("Repeated template continuation");
    seen.add(page.next);
    next = page.next;
  }
  return hold("Template inventory exceeds the bounded page limit");
}

// Some deployments return the complete private template in the filtered
// list. Preserve that successful single GET; Console summaries need a point read.
function fullListMatch(body: unknown): TenantTemplateRead | null {
  if (!object(body) || !Array.isArray(body.templates)) return null;
  const raw = body.templates[0];
  if (
    !object(raw) ||
    !raw.owner ||
    !raw.factory ||
    !raw.public_access ||
    !raw.object ||
    !Array.isArray(raw.actions)
  )
    return null;
  const t = parseTemplate(raw);
  return t.custom &&
    t.metadata &&
    t.publicCustom &&
    t.maxSupply !== null &&
    t.mintedCount !== null
    ? t
    : null;
}

async function readMatch(
  c: TenantContext,
  p: SenderPresence,
  row: Row,
): Promise<TenantTemplateRead> {
  const result = await withSession(
    c,
    p,
    "readTemplate",
    { params: { templateId: row.id } },
    { read: true },
  );
  if (result.kind !== "ok")
    return hold(`Exact template detail unavailable (${statusOf(result)})`);
  if (
    !object(result.json) ||
    !scopeMatches(result.json, p.workspace.organizationId)
  )
    return hold("Exact template detail has a different organization");
  const t = parseTemplate(result.json);
  if (t.id !== row.id || t.name !== row.name)
    return hold("Exact template detail differs from the listing");
  return t;
}

/** The named template under the proved owner's active organization. Null
 * means read-only reconciliation is required and cannot authorize creation. */
export async function readNativeTemplateMatches(
  context: TenantContext,
  presence: SenderPresence,
  name: string,
): Promise<MatchResult> {
  let prefix = "";
  try {
    const org = presence.workspace.organizationId;
    if (presence.access.credential().organizationId !== org)
      return hold("The active template organization changed");
    const exact = await withSession(
      context,
      presence,
      "findTemplates",
      { query: { name, limit: "2" } },
      { read: true },
    );
    let observed: Row | undefined;
    if (exact.kind === "ok") {
      const page = pageOf(exact.json, 2, org),
        matches = page.rows.filter((t) => t.name === name);
      if (matches.length > 1)
        return hold("Multiple templates have the exact policy name");
      if (
        page.total !== null &&
        (page.next
          ? page.total <= page.rows.length
          : page.total !== page.rows.length)
      )
        return hold(
          "The exact template result count conflicts with its continuation",
        );
      observed = matches[0];
      if (!page.next && page.rows.every((t) => t.name === name)) {
        return {
          matches: observed
            ? [
                fullListMatch(exact.json) ??
                  (await readMatch(context, presence, observed)),
              ]
            : [],
          detail: "Complete exact organization template query",
        };
      }
      prefix = "Exact template query was not an exhaustive name filter. ";
    } else {
      prefix = `Exact template query unavailable (${statusOf(exact)}). `;
      if (exact.status === 401 || exact.status === 403 || exact.status === 429)
        return hold(
          "Check the owner's template read permission or retry after the limit",
        );
    }
    const first = await inventory(context, presence, name, PAGE_LIMIT);
    if (first.pages > 1 || first.rows.length === PAGE_LIMIT) {
      // A second traversal with different boundaries catches silently dropped
      // pages, ignored cursors and changes during an inventory scan.
      const second = await inventory(context, presence, name, PAGE_LIMIT - 1);
      if (
        first.rows.length !== second.rows.length ||
        first.rows.some(
          (r, i) =>
            r.id !== second.rows[i]?.id || r.name !== second.rows[i]?.name,
        )
      )
        return hold(
          "The organization template inventory changed between reads",
        );
    }
    if (observed && observed.id !== first.match?.id)
      return hold("Exact template read and organization inventory disagree");
    return {
      matches: first.match
        ? [await readMatch(context, presence, first.match)]
        : [],
      detail: "Complete authenticated organization template inventory",
    };
  } catch (error) {
    return { matches: null, detail: prefix + reason(error) };
  }
}
