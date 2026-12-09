import type { TenantAgreementView } from "./view.ts";

export async function readWorkspaceAgreement(id: string, signal?: AbortSignal) {
  try {
    const response = await fetch(
      `/api/workspace/agreements/${encodeURIComponent(id)}`,
      {
        cache: "no-store",
        signal,
      },
    );
    const payload = (await response.json().catch(() => null)) as {
      code?: string;
      error?: string;
      view?: TenantAgreementView;
    } | null;
    return {
      status: response.status,
      code: payload?.code,
      error: payload?.error,
      view:
        response.ok && payload?.view?.envelope?.id === id
          ? payload.view
          : undefined,
    };
  } catch {
    return { status: 0, error: "The connection dropped. Try again." };
  }
}

export type KickoffReadbackRequest = {
  action: "start" | "resume" | "check";
  code?: string;
  error?: string;
  status: number;
};

export function kickoffReadbackOutcome(
  request: KickoffReadbackRequest,
  view:
    | {
        envelope: Pick<TenantAgreementView["envelope"], "status">;
        kickoff?: TenantAgreementView["kickoff"];
      }
    | undefined,
): { state: "current" | "unknown" } | { state: "rejected"; message: string } {
  if (!view) return { state: "unknown" };

  // A host timeout or a lost response can occur after the freeze was saved.
  // A draft without a saved kickoff may also be read while Start is still running.
  const rejected =
    request.status >= 400 &&
    request.status < 500 &&
    request.status !== 408 &&
    request.code &&
    request.code !== "dual_uncertain" &&
    request.error;
  if (request.action === "check" || view.envelope.status !== "draft") {
    return { state: "current" };
  }
  if (view.kickoff) {
    return request.action === "resume" &&
      view.kickoff.state === "needs_owner" &&
      rejected
      ? { state: "rejected", message: rejected }
      : { state: "current" };
  }
  return rejected
    ? { state: "rejected", message: rejected }
    : { state: "unknown" };
}

export function savedKickoffStatus({
  kickoff,
  approval,
  record,
}: Pick<TenantAgreementView, "kickoff" | "approval"> & {
  record: {
    stages: ReadonlyArray<
      Pick<
        NonNullable<TenantAgreementView["record"]>["stages"][number],
        "stage" | "state"
      >
    >;
  } | null;
}): string {
  if (kickoff?.state === "needs_owner") {
    return (
      kickoff.problem ??
      "The workspace owner needs to review the saved setup before invitations can go out."
    );
  }
  if (
    !record?.stages.some(
      (stage) => stage.stage === "issued" && stage.state === "confirmed",
    )
  ) {
    return "SignuDoc is checking the agreement on Dual before preparing invitations.";
  }
  if (approval?.state === "rejected") {
    return "The required approval was rejected. Invitations will not be sent.";
  }
  if (approval && approval.state !== "approved") {
    return "Dual confirmed the agreement. Invitations will go out after Dual confirms every required approval.";
  }
  return "Dual confirmed the agreement. SignuDoc is preparing invitations for the first eligible guests.";
}
