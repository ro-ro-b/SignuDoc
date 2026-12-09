import type { HandoffDisplay } from "@/lib/managed-provider/services";
import type {
  InvitationState,
  RelationshipStatus,
} from "@/lib/managed-provider/protocol";
import type { ProviderEventKind } from "@/lib/managed-provider/relations";

// Words and tones the provider console and the client's Service providers
// page share. Plain data, safe on the server and in the browser.

export type Tone = "accent" | "danger" | "neutral" | "success" | "warning";

export function pillClass(tone: Tone): string {
  return `pill pill-${tone}`;
}

export const HANDOFF_LABELS: Record<
  HandoffDisplay,
  { label: string; tone: Tone }
> = {
  cancelled: { label: "Withdrawn", tone: "neutral" },
  completed: { label: "Signed", tone: "success" },
  declined: { label: "Declined", tone: "danger" },
  dismissed: { label: "Set aside by client", tone: "neutral" },
  draft: { label: "Draft started", tone: "accent" },
  expired: { label: "Expired", tone: "neutral" },
  follow_up: { label: "Follow up", tone: "warning" },
  removed: { label: "Draft removed", tone: "neutral" },
  sent: { label: "Out for signature", tone: "accent" },
  voided: { label: "Withdrawn by client", tone: "neutral" },
  waiting: { label: "Waiting for client", tone: "neutral" },
};

export function relationshipLabel(grant: {
  live?: boolean;
  status: RelationshipStatus;
}): { label: string; tone: Tone } {
  if (grant.status === "revoked")
    return { label: "Revoked by client", tone: "danger" };
  if (grant.status === "ended") return { label: "Ended", tone: "neutral" };
  if (grant.live === false)
    return { label: "Needs a new approval", tone: "warning" };
  return { label: "Active", tone: "success" };
}

export const INVITATION_LABELS: Record<
  InvitationState | "expired",
  { label: string; tone: Tone }
> = {
  accepted: { label: "Approved", tone: "success" },
  declined: { label: "Declined", tone: "danger" },
  expired: { label: "Expired", tone: "neutral" },
  open: { label: "Waiting for approval", tone: "warning" },
  withdrawn: { label: "Withdrawn", tone: "neutral" },
};

export const EVENT_LABELS: Record<ProviderEventKind, string> = {
  grant_approved: "approved access",
  grant_narrowed: "narrowed access",
  grant_revoked: "revoked access",
  handoff_cancelled: "withdrew a prepared draft",
  handoff_dismissed: "set a prepared draft aside",
  handoff_prepared: "prepared a draft",
  handoff_started: "started a prepared draft",
  invitation_created: "created a connection code",
  invitation_declined: "declined a connection code",
  invitation_withdrawn: "withdrew a connection code",
  package_archived: "archived a package",
  package_created: "created a package",
  package_mapped: "mapped a package to a template",
  package_unmapped: "removed a template mapping",
  package_updated: "updated a package",
  profile_saved: "saved the provider profile",
  relationship_ended: "ended the relationship",
};

/** "Provider owner", "Client owner", "Provider team member". */
export function actorLabel(actor: {
  email: string | null;
  role: "member" | "owner";
  side: "client" | "provider";
}): string {
  const who = `${actor.side === "provider" ? "Provider" : "Client"} ${
    actor.role === "owner" ? "owner" : "team member"
  }`;

  return actor.email ? `${who} (${actor.email})` : who;
}

/** A short, human detail for an activity line, from the event's own detail. */
export function eventDetail(detail: Record<string, unknown>): string | null {
  for (const key of [
    "title",
    "templateName",
    "name",
    "clientLabel",
    "displayName",
  ]) {
    const value = detail[key];

    if (typeof value === "string" && value.trim()) return value;
  }

  return null;
}

export function shortId(id: string): string {
  return `${id.slice(0, 6)}…${id.slice(-4)}`;
}
