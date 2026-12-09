import type { TenantRouting } from "./protocol.ts";

type DraftGuidanceOptions = {
  mainnet: boolean;
  replacement: boolean;
  automaticInvitations: boolean;
  approvalRequired: boolean;
  guests: readonly { name: string; hasSignatureField?: boolean }[];
  routing?: TenantRouting;
};

type DraftGuidanceStep = {
  detail: string;
  step: "review" | "fields" | "record" | "send";
  title: string;
};

function signatureFieldGuidance(guests: DraftGuidanceOptions["guests"]): string {
  const needsFields = guests.filter((guest) => guest.hasSignatureField === false);
  if (needsFields.length > 0) {
    const names = new Intl.ListFormat("en").format(needsFields.map((guest) => guest.name));
    return `Add a Signature field for ${names}, then save.`;
  }

  if (guests.length > 0 && guests.every((guest) => guest.hasSignatureField === true)) {
    const ready = guests.length === 1
      ? "The guest has a Signature field."
      : guests.length === 2
        ? "Both guests have a Signature field."
        : "Every guest has a Signature field.";
    return `${ready} Check where each guest signs.`;
  }

  return "Check that each guest has at least one Signature field. Save any changes.";
}

export function draftGuidance({
  mainnet,
  replacement,
  automaticInvitations,
  approvalRequired,
  guests,
  routing,
}: DraftGuidanceOptions): DraftGuidanceStep[] {
  const invitations = guests.length === 1
    ? "This invites the guest."
    : routing === "parallel"
      ? "All guests are invited together and can sign in any order."
      : routing?.startsWith("mixed:")
        ? "The first group is invited together. The next group is invited once all signatures from the previous group are confirmed."
        : "This invites the first guest. Each following guest is invited once the previous signature is confirmed.";
  const approval = approvalRequired ? " and the required approval is complete" : "";
  const feeDetail = mainnet
    ? "Recording locks the fields and uses real funds from your organization’s Mainnet balance."
    : "Starting locks the fields and uses your organization’s Sandbox test balance.";

  return [
    {
      step: "review",
      title: "Review the PDF and guests",
      detail: "Check the PDF, guest email addresses and signing order.",
    },
    {
      step: "fields",
      title: replacement ? "Check the replacement" : "Check signature fields",
      detail: replacement
        ? "The replacement keeps the original field layout for the remaining guests. That layout is locked."
        : signatureFieldGuidance(guests),
    },
    {
      step: "record",
      title: mainnet ? "Review Mainnet fees and invitations" : automaticInvitations ? "Start and send" : "Start the agreement",
      detail: feeDetail,
    },
    ...(!automaticInvitations ? [{
      step: "send",
      title: "Send invitations",
      detail: `Once the record is confirmed${approval}, review the signing period, confirm electronic signing and select Send. ${invitations}`,
    } as const] : []),
  ];
}

/** The given guests are already in signing order. */
export function firstInvitationGuests<T>(guests: readonly T[], routing?: TenantRouting): readonly T[] {
  if (routing === "parallel") return guests;
  if (!routing?.startsWith("mixed:")) return guests.slice(0, 1);
  const groups = routing.slice(6).split(",");
  return guests.filter((_, index) => groups[index] === "1");
}
