"use client";

import { DualText, dualLabel } from "@/components/layout/dual-wordmark";
import { CounterpartFeeReview } from "./counterpart-fee-review";
import { followSubmittedReceipt } from "./submitted-receipt";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import {
  compareClauses,
  workOrderTerms,
  type Clause,
} from "@/lib/negotiations/terms";
import type {
  OrderSummary,
  WorkOrderView,
  VersionView,
} from "@/lib/negotiations/work-orders";

type Role = "owner" | "member";
const base = "/api/workspace/negotiations";
const field =
  "mt-1 block w-full rounded-md border border-(--border) bg-(--bg) px-3 py-2 text-sm";
async function request<T>(
  url: string,
  method = "GET",
  body?: unknown,
  signal?: AbortSignal,
  onChecking?: () => void,
): Promise<T> {
  const started = await fetch(url, {
    method,
    cache: "no-store",
    signal,
    ...(body
      ? {
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        }
      : {}),
  });
  const response =
    onChecking && signal
      ? await followSubmittedReceipt(started, signal, onChecking)
      : started;
  const value = await response.json();
  if (!response.ok)
    throw new Error(value.error ?? "The work order could not be loaded.");
  return value;
}
const err = (e: unknown) =>
  e instanceof Error ? e.message : "The work order could not be loaded.";
function ClauseFields({
  values,
  onChange,
}: {
  values: Clause[];
  onChange: (v: Clause[]) => void;
}) {
  function edit(i: number, key: keyof Clause, value: string) {
    onChange(values.map((c, n) => (n === i ? { ...c, [key]: value } : c)));
  }
  return (
    <fieldset className="space-y-3">
      <legend className="font-medium">Clauses</legend>
      {values.map((c, i) => (
        <div className="space-y-2 border-l-2 border-(--border) pl-3" key={i}>
          <label className="block text-sm">
            Clause {i + 1} title
            <input
              required
              maxLength={100}
              className={field}
              value={c.title}
              onChange={(e) => edit(i, "title", e.target.value)}
            />
          </label>
          <label className="block text-sm">
            Clause {i + 1} terms
            <textarea
              required
              maxLength={1600}
              rows={2}
              className={field}
              value={c.text}
              onChange={(e) => edit(i, "text", e.target.value)}
            />
          </label>
          {values.length > 1 && (
            <Button
              type="button"
              variant="ghost"
              onClick={() => onChange(values.filter((_, n) => n !== i))}
            >
              Remove clause {i + 1}
            </Button>
          )}
        </div>
      ))}
      {values.length < 8 && (
        <Button
          type="button"
          variant="outline"
          onClick={() => onChange([...values, { title: "", text: "" }])}
        >
          Add clause
        </Button>
      )}
    </fieldset>
  );
}
const stage = (k: VersionView["kind"]) =>
  k === "opening"
    ? "Opening terms"
    : k === "proposal"
      ? "Counterpart proposal"
      : "Accepted";
export function WorkspaceNegotiations() {
  const router = useRouter(),
    [role, setRole] = useState<Role | null>(null),
    [orders, setOrders] = useState<OrderSummary[]>([]);
  const [members, setMembers] = useState<{ walletId: string; label: string }[]>(
      [],
    ),
    [title, setTitle] = useState(""),
    [who, setWho] = useState("");
  const [guest, setGuest] = useState(""),
    [email, setEmail] = useState(""),
    [values, setValues] = useState(workOrderTerms);
  const [reuse, setReuse] = useState(""),
    [busy, setBusy] = useState(false),
    [error, setError] = useState(""),
    [show, setShow] = useState(false);
  const tracking = useRef<AbortController | null>(null);
  const [checking, setChecking] = useState(false);
  useEffect(() => () => tracking.current?.abort(), []);
  const [reviewId, setReviewId] = useState("");
  const [mainnetReview, setMainnetReview] = useState<{ digest: string; summary: string } | null>(null);
  const openingRequest = useRef<{ body: string; id: string } | null>(null);
  useEffect(() => {
    const ctrl = new AbortController();
    request<{ role: Role; orders: OrderSummary[] }>(
      base,
      "GET",
      undefined,
      ctrl.signal,
    )
      .then(async (data) => {
        setRole(data.role);
        setOrders(data.orders);
        if (data.role === "owner") {
          const data = await request<{ approvers: typeof members }>(
            "/api/workspace/approval-members",
            "GET",
            undefined,
            ctrl.signal,
          );
          setMembers(data.approvers);
        }
      })
      .catch((e) => {
        if (!ctrl.signal.aborted) setError(err(e));
      });
    return () => ctrl.abort();
  }, []);
  async function choose(id: string) {
    setBusy(true);
    setError("");
    try {
      if (id) {
        const d = await request<{ order: WorkOrderView }>(base + "/" + id);
        const accepted = d.order.versions.at(-1);
        if (!accepted?.verified || accepted.kind !== "acceptance")
          throw new Error("This source has no verified accepted terms.");
        setValues(accepted.clauses);
      } else setValues(workOrderTerms);
      setReuse(id);
    } catch (e) {
      setError(err(e));
    } finally {
      setBusy(false);
    }
  }
  async function open(reviewSha256?: string) {
    setBusy(true);
    setError("");
    const description = JSON.stringify([
      title,
      who,
      guest,
      email,
      values,
      reuse,
    ]);
    if (openingRequest.current?.body !== description)
      openingRequest.current = { body: description, id: crypto.randomUUID() };
    const id = openingRequest.current.id;
    const ctrl = new AbortController();
    tracking.current = ctrl;
    let submitted = false;
    setReviewId("");
    try {
      const result = await request<{ mainnetReview?: { digest: string; summary: string } }>(
        base,
        "POST",
        {
          action: "open",
          id,
          title,
          counterpart: who,
          guest: { name: guest, email },
          clauses: values,
          reuseFrom: reuse || null,
          ...(reviewSha256 ? { mainnetReviewSha256: reviewSha256 } : {}),
        },
        ctrl.signal,
        () => {
          submitted = true;
          setChecking(true);
        },
      );
      if (result.mainnetReview) {
        setMainnetReview(result.mainnetReview);
        setBusy(false);
        return;
      }
      router.push("/workspace/negotiations/" + id);
    } catch (e) {
      if (ctrl.signal.aborted) return;
      if (submitted) {
        setReviewId(id);
        setChecking(false);
        setBusy(false);
        setError(err(e));
        return;
      }
      // A lost response may follow a saved case. Offer that exact case for review.
      setError(err(e));
      try {
        await request(base + "/" + id, "GET", undefined, ctrl.signal);
        setReviewId(id);
      } catch {
        // A request rejected before the case existed has no review link.
      } finally {
        setBusy(false);
      }
    }
  }
  return (
    <div className="space-y-5">
      <header className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-2xl font-semibold">Work-order negotiations</h1>
        {role === "owner" && (
          <Button onClick={() => setShow(!show)}>
            {show ? "Close editor" : "Prepare work order"}
          </Button>
        )}
      </header>
      {checking && <p role="status"><DualText>Checking the submitted action on Dual…</DualText></p>}
      {error && <p role="alert">{error}</p>}
      {mainnetReview && (
        <section className="well space-y-3 p-4" role="status">
          <p>{dualLabel(mainnetReview.summary)}</p>
          <p className="break-all font-mono text-xs">Review digest {mainnetReview.digest}</p>
          <Button disabled={busy} onClick={() => void open(mainnetReview.digest)}>Authorize Mainnet fee and share terms</Button>
        </section>
      )}
      {error && reviewId && (
        <Link
          className="underline"
          href={"/workspace/negotiations/" + reviewId}
        >
          Review saved work order
        </Link>
      )}
      {show && (
        <form
          className="well max-w-3xl space-y-4 p-5"
          onSubmit={(e) => {
            e.preventDefault();
            void open();
          }}
        >
          <label className="block text-sm">
            Work-order title
            <input
              required
              className={field}
              maxLength={100}
              value={title}
              onChange={(e) => setTitle(e.target.value)}
            />
          </label>
          <label className="block text-sm">
            Counterpart
            <select
              required
              className={field}
              value={who}
              onChange={(e) => setWho(e.target.value)}
            >
              <option value="">Select a workspace member</option>
              {members.map((m) => (
                <option key={m.walletId} value={m.walletId}>
                  {m.label}
                </option>
              ))}
            </select>
          </label>
          <div className="grid gap-3 sm:grid-cols-2">
            <label className="text-sm">
              Signing guest name
              <input
                required
                className={field}
                value={guest}
                onChange={(e) => setGuest(e.target.value)}
              />
            </label>
            <label className="text-sm">
              Signing guest email
              <input
                required
                type="email"
                className={field}
                value={email}
                onChange={(e) => setEmail(e.target.value)}
              />
            </label>
          </div>
          <label className="block text-sm">
            Starting terms
            <select
              className={field}
              disabled={busy}
              value={reuse}
              onChange={(e) => void choose(e.target.value)}
            >
              <option value="">Editable work-order terms</option>
              {orders
                .filter((o) => o.kind === "acceptance" && o.confirmed)
                .map((o) => (
                  <option key={o.id} value={o.id}>
                    {o.title} · accepted terms
                  </option>
                ))}
            </select>
          </label>
          {reuse ? (
            <ul className="list-disc space-y-2 pl-5">
              {values.map((c, i) => (
                <li key={i}>
                  <strong>{c.title}</strong> · {c.text}
                </li>
              ))}
            </ul>
          ) : (
            <ClauseFields values={values} onChange={setValues} />
          )}
          <Button disabled={busy} type="submit">
            Share opening terms
          </Button>
        </form>
      )}
      {orders.length > 0 ? (
        <ul className="divide-y rounded-md border border-(--border)">
          {orders.map((o) => (
            <li key={o.id}>
              <Link
                className="block p-4 hover:underline"
                href={"/workspace/negotiations/" + o.id}
              >
                <strong>{o.title}</strong>
                <span className="ml-3 text-sm">
                  {stage(o.kind)} ·{" "}
                  {dualLabel(o.confirmed
                    ? "Version " +
                      (o.kind === "acceptance" ? o.revision - 1 : o.revision)
                    : o.submitted
                      ? "Awaiting Dual receipt"
                      : "Action needs review")}
                </span>
              </Link>
            </li>
          ))}
        </ul>
      ) : role ? (
        <p>No work orders to review.</p>
      ) : (
        !error && <p role="status">Loading work orders…</p>
      )}
    </div>
  );
}
function Comparison({ before, after }: { before: Clause[]; after: Clause[] }) {
  return (
    <section className="space-y-3" aria-label="Clause comparison">
      <h3 className="font-semibold">Clause comparison</h3>
      {compareClauses(before, after).map(({ before: a, after: b }, i) => {
        const changed = a?.title !== b?.title || a?.text !== b?.text;
        if (!changed && b)
          return (
            <p key={i} className="text-sm">
              <strong>{b.title}</strong> · Unchanged
            </p>
          );
        return (
          <div
            key={i}
            className="grid gap-3 rounded-md border border-(--border) p-3 sm:grid-cols-2"
          >
            <div>
              <p className="text-xs font-semibold">Before</p>
              {a ? (
                <>
                  <h4>{a.title}</h4>
                  <del className="whitespace-pre-wrap text-sm">{a.text}</del>
                </>
              ) : (
                <p>Clause added</p>
              )}
            </div>
            <div>
              <p className="text-xs font-semibold">After</p>
              {b ? (
                <>
                  <h4>{b.title}</h4>
                  <ins className="whitespace-pre-wrap text-sm">{b.text}</ins>
                </>
              ) : (
                <p>Clause removed</p>
              )}
            </div>
          </div>
        );
      })}
    </section>
  );
}
export function WorkspaceNegotiation({ orderId }: { orderId: string }) {
  const route = base + "/" + encodeURIComponent(orderId),
    [order, setOrder] = useState<WorkOrderView | null>(null),
    [role, setRole] = useState<Role | null>(null);
  const [busy, setBusy] = useState(false),
    [error, setError] = useState(""),
    [editing, setEditing] = useState(false),
    [editBase, setEditBase] = useState<VersionView | null>(null),
    [changes, setChanges] = useState<Clause[]>([]);
  const tracking = useRef<AbortController | null>(null);
  const [checking, setChecking] = useState(false);
  useEffect(() => () => tracking.current?.abort(), []);
  const [viewRevision, setRevision] = useState<number | null>(null),
    [refresh, setRefresh] = useState(0);
  const [mainnetReview, setMainnetReview] = useState<{ action: "propose" | "accept" | "generate" | "resume"; digest: string; summary: string; requestId?: string } | null>(null);
  useEffect(() => {
    const ctrl = new AbortController();
    request<{ role: Role; order: WorkOrderView }>(
      route,
      "GET",
      undefined,
      ctrl.signal,
    )
      .then((d) => {
        setRole(d.role);
        setOrder(d.order);
      })
      .catch((e) => {
        if (!ctrl.signal.aborted) setError(err(e));
      });
    return () => ctrl.abort();
  }, [route, refresh]);
  const latest = order?.versions.at(-1),
    selected =
      order?.versions.find((v) => v.revision === viewRevision) ?? latest;
  async function act(action: "propose" | "accept" | "generate" | "resume", reviewSha256?: string) {
    if (!latest) return;
    const reviewed = action === "propose" ? editBase : latest;
    if (!reviewed) return;
    const ctrl = new AbortController();
    tracking.current = ctrl;
    setBusy(true);
    setError("");
    const requestId = ["propose", "accept"].includes(action)
      ? (reviewSha256 ? mainnetReview?.requestId : crypto.randomUUID())
      : undefined;
    try {
      const d = await request<{ order?: WorkOrderView; mainnetReview?: { digest: string; summary?: string } }>(
        route,
        role === "member" ? "PATCH" : "POST",
        {
          action,
          revision: reviewed.revision,
          digest: reviewed.digest,
          ...(requestId ? { requestId } : {}),
          ...(action === "propose" ? { clauses: changes } : {}),
          ...(reviewSha256 ? { mainnetReviewSha256: reviewSha256 } : {}),
        },
        ctrl.signal,
        () => setChecking(true),
      );
      if (d.mainnetReview?.digest) {
        setMainnetReview({ action, requestId, digest: d.mainnetReview.digest, summary: d.mainnetReview.summary ?? "Review this Mainnet operation." });
        return;
      }
      setMainnetReview(null);
      if (d.order) setOrder(d.order);
      setEditing(false);
      setRevision(null);
    } catch (e) {
      if (ctrl.signal.aborted) return;
      setError(err(e));
      setRefresh((n) => n + 1);
    } finally {
      setChecking(false);
      setBusy(false);
    }
  }
  const proposal =
    selected?.kind === "acceptance"
      ? order?.versions.find((v) => v.revision === selected.revision - 1)
      : selected;
  const previous = proposal
    ? order?.versions.find((v) => v.revision === proposal.revision - 1)
    : null;
  return (
    <div className="max-w-4xl space-y-5">
      <Link className="text-sm underline" href="/workspace/negotiations">
        All work orders
      </Link>
      {checking && <p role="status"><DualText>Checking the submitted action on Dual…</DualText></p>}
      {error && <p role="alert">{error}</p>}
      {mainnetReview && <section className="well space-y-3 p-4" role="status"><p>{dualLabel(mainnetReview.summary)}</p><p className="break-all font-mono text-xs">Review digest {mainnetReview.digest}</p><Button disabled={busy} onClick={() => void act(mainnetReview.action, mainnetReview.digest)}>Authorize Mainnet fee and continue</Button></section>}
      {!order || !latest || !selected ? (
        <p role="status">Loading work order…</p>
      ) : (
        <>
          <h1 className="text-2xl font-semibold">{order.title}</h1>
          <p className="text-sm">
            Counterpart · {order.counterpart}
            <br />
            Signing guest · {order.guest.name} ({order.guest.email})
          </p>
          {order.counterpartReview && role && <CounterpartFeeReview key={order.counterpartReview.reviewDigest} route={route} role={role} review={order.counterpartReview} onOrder={setOrder} />}
          {order.reusedFrom && (
            <Link
              className="underline"
              href={"/workspace/negotiations/" + order.reusedFrom}
            >
              Accepted source terms
            </Link>
          )}
          <label className="block text-sm">
            Review version
            <select
              className={field}
              value={selected.revision}
              onChange={(e) => {
                setRevision(Number(e.target.value));
                setEditing(false);
              }}
            >
              {order.versions.map((v) => (
                <option key={v.revision} value={v.revision}>
                  {v.kind === "acceptance" ? v.revision - 1 : v.revision} ·{" "}
                  {stage(v.kind)}
                  {v.verified
                    ? ""
                    : v.submitted
                      ? " · Awaiting Dual receipt"
                      : " · Action needs review"}
                </option>
              ))}
            </select>
          </label>
          {proposal && previous ? (
            <Comparison before={previous.clauses} after={proposal.clauses} />
          ) : (
            <section className="space-y-3">
              {selected.clauses.map((c, i) => (
                <div key={i}>
                  <h3 className="font-semibold">{c.title}</h3>
                  <p className="whitespace-pre-wrap">{c.text}</p>
                </div>
              ))}
            </section>
          )}
          {selected.verified && (
            <a
              className="inline-block underline"
              target="_blank"
              rel="noreferrer"
              href={route + "/pdf?version=" + selected.revision}
            >
              Review this version’s PDF
            </a>
          )}
          <details className="break-all text-xs">
            <summary>Version evidence</summary>
            <p>Terms digest · {selected.digest}</p>
            <p>PDF SHA-256 · {selected.pdfHash}</p>
            {selected.receipt && (
              <p><DualText>
                Dual object · </DualText>{selected.receipt.objectId}
                <br />
                Action · {selected.receipt.actionId}
              </p>
            )}
          </details>
          {selected === latest && (
            <div className="space-y-4">
              {!latest.verified &&
                (role === "owner"
                  ? latest.kind !== "proposal"
                  : latest.kind === "proposal") && (
                  <Button disabled={busy} onClick={() => act("resume")}>
                    {latest.submitted ? "Check saved" : "Review saved"}{" "}
                    {stage(latest.kind).toLowerCase()}
                  </Button>
                )}
              {latest.verified &&
                latest.kind !== "acceptance" &&
                role === "member" &&
                (editing ? (
                  <form
                    className="space-y-3"
                    onSubmit={(e) => {
                      e.preventDefault();
                      void act("propose");
                    }}
                  >
                    <ClauseFields values={changes} onChange={setChanges} />
                    <Button disabled={busy} type="submit">
                      {order.counterpartReview !== undefined ? "Save proposal for owner fee review" : "Submit proposed version"}
                    </Button>
                  </form>
                ) : (
                  <Button
                    onClick={() => {
                      setChanges(latest.clauses);
                      setEditBase(latest);
                      setEditing(true);
                    }}
                  >
                    Propose clause changes
                  </Button>
                ))}
              {latest.verified &&
                latest.kind === "proposal" &&
                role === "owner" && (
                  <Button disabled={busy} onClick={() => act("accept")}>
                    Accept version {latest.revision}<DualText> on Dual
                  </DualText></Button>
                )}
              {latest.verified &&
                latest.kind === "acceptance" &&
                role === "owner" &&
                (order.draftId ? (
                  <Link
                    className="btn-primary"
                    href={"/workspace/agreements/" + order.draftId}
                  >
                    Open signing draft
                  </Link>
                ) : (
                  <Button disabled={busy} onClick={() => act("generate")}>
                    Generate signing draft
                  </Button>
                ))}
            </div>
          )}
        </>
      )}
      <Button
        variant="ghost"
        disabled={busy}
        onClick={() => {
          setError("");
          setRefresh((n) => n + 1);
        }}
      >
        Refresh version history
      </Button>
    </div>
  );
}
