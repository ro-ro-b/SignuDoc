export type DraftRequest = {
  requestId: string;
  templateId: string;
  templateName: string;
  sourceEnvelopeId?: string | null;
  grantId: string;
  grantName: string;
  title: string;
  status: "pending" | "fulfilled" | "failed";
  failureReason?: string | null;
  createdAt: number;
  envelopeId: string | null;
  redirectPath: string | null;
};

export type DraftRequests = {
  workspaceId: string;
  grants: { id: string; name: string; expiresAt: number }[];
  requests: DraftRequest[];
};

export type DraftFields = {
  title: string;
  guests: { name: string; email: string }[];
  routingValue?: string | number | null;
};

export type SavedDraftChoice = DraftFields & {
  templateId: string;
  templateSha256: string;
  grantId: string;
  sourceEnvelopeId?: string;
};

type Pickup = {
  templateId: string;
  grantId: string;
  pickupReadyUntil: number;
};

export type DraftGallery = DraftRequests & {
  pickups: Pickup[];
  savedChoices: SavedDraftChoice[];
};

export type TrackedDraftRequest = {
  expectedWorkspace: string;
  templateId: string;
  grantId: string;
  requestId: string;
};

export function pickRequests(payload: unknown): DraftRequests | null {
  const data = payload as DraftRequests | null;
  return typeof data?.workspaceId === "string" &&
    Array.isArray(data.grants) &&
    Array.isArray(data.requests)
    ? data
    : null;
}

export function pickGallery(payload: unknown): DraftGallery | null {
  const data = pickRequests(payload) as DraftGallery | null;
  return data
    ? {
        ...data,
        pickups: Array.isArray(data.pickups) ? data.pickups : [],
        savedChoices: Array.isArray(data.savedChoices) ? data.savedChoices : [],
      }
    : null;
}

export function trackedDraftFromStorage(value: string | null) {
  try {
    const target = JSON.parse(value ?? "null") as TrackedDraftRequest | null;
    if (
      target &&
      [
        target.expectedWorkspace,
        target.templateId,
        target.grantId,
        target.requestId,
      ].every((id) => typeof id === "string" && id.length > 0)
    ) {
      const { expectedWorkspace, templateId, grantId, requestId } = target;
      return { expectedWorkspace, templateId, grantId, requestId };
    }
  } catch {
    // An invalid marker can safely be discarded.
  }
  return null;
}

export function pickupReady(
  data: DraftGallery | null,
  templateId: string,
  grantId: string,
  now: number,
) {
  return Boolean(
    data?.grants.some(
      (grant) => grant.id === grantId && grant.expiresAt > now,
    ) &&
    data.pickups.some(
      (pickup) =>
        pickup.templateId === templateId &&
        pickup.grantId === grantId &&
        pickup.pickupReadyUntil > now,
    ),
  );
}

export function savedChoice(
  data: DraftGallery | null,
  template: { id: string; conditionalThreshold?: number; roleNames: string[] },
) {
  return data?.savedChoices.find(
    (choice) =>
      choice?.templateId === template.id &&
      data.grants.some((grant) => grant.id === choice.grantId) &&
      /^[a-f0-9]{64}$/.test(choice.templateSha256) &&
      typeof choice.title === "string" &&
      choice.title.trim().length > 0 &&
      Array.isArray(choice.guests) &&
      choice.guests.length === template.roleNames.length &&
      choice.guests.every(
        (guest) =>
          typeof guest?.name === "string" &&
          guest.name.trim().length > 0 &&
          typeof guest.email === "string" &&
          guest.email.trim().length > 0,
      ) &&
      (template.conditionalThreshold === undefined ||
        (Number.isInteger(choice.routingValue) &&
          Number(choice.routingValue) >= 0 &&
          Number(choice.routingValue) <= 999_999_999)),
  );
}

export function matchesDraftRequest(
  request: DraftRequest | null | undefined,
  target: TrackedDraftRequest,
) {
  return request?.requestId === target.requestId &&
    request.templateId === target.templateId &&
    request.grantId === target.grantId
    ? request
    : null;
}

export function exactDraftRequest(
  data: DraftRequests | null,
  target: TrackedDraftRequest,
) {
  return data?.workspaceId === target.expectedWorkspace
    ? matchesDraftRequest(
        data.requests.find(({ requestId }) => requestId === target.requestId),
        target,
      )
    : null;
}

export function draftPath(request: DraftRequest | null): string | null {
  if (
    request?.status !== "fulfilled" ||
    typeof request.envelopeId !== "string" ||
    !/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(request.envelopeId)
  )
    return null;
  const expected = `/workspace/agreements/${encodeURIComponent(request.envelopeId)}`;
  return request.redirectPath === expected ? expected : null;
}
