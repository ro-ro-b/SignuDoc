import type {
  evaluateWorkPlan,
  WorkFact,
  WorkPlan,
} from "@/lib/agent-workbench/model";

export type WorkResult = ReturnType<typeof evaluateWorkPlan>;
export type WorkStatus = WorkResult["status"];

export type StudioVersion = {
  version: number;
  updatedAt: string;
  status: WorkStatus;
};

export type StudioCase = StudioVersion & {
  id: string;
  name: string;
  question: string;
};

export type StudioRecord = {
  id: string;
  version: number;
  updatedAt: string;
  plan: WorkPlan;
  facts: WorkFact[];
  result: WorkResult;
  versions: StudioVersion[];
};

export type SaveCommand = {
  expectedWorkspaceId: string;
  caseId: string;
  requestId: string;
  expectedVersion: number;
  plan: WorkPlan;
  facts: WorkFact[];
};

const endpoint = "/api/workspace/agent-workbench";

export class StudioRequestError extends Error {
  constructor(
    message: string,
    readonly status?: number,
    readonly code?: string,
  ) {
    super(message);
  }

  get scopeChanged() {
    return (
      this.status === 401 ||
      this.status === 403 ||
      this.code === "workspace_mismatch" ||
      this.code === "mismatch"
    );
  }

  get uncertain() {
    return this.status === undefined || this.status >= 500;
  }
}

async function studioRequest<T>(
  url: string,
  options: RequestInit,
  signal: AbortSignal,
  read: (data: Record<string, unknown>) => T | undefined,
): Promise<T> {
  let response: Response;
  try {
    response = await fetch(url, {
      credentials: "same-origin",
      cache: "no-store",
      ...options,
      signal: AbortSignal.any([signal, AbortSignal.timeout(20_000)]),
    });
  } catch {
    throw new StudioRequestError(
      "The workspace request could not be confirmed.",
    );
  }

  const data = (await response.json().catch(() => null)) as Record<
    string,
    unknown
  > | null;
  if (!response.ok) {
    throw new StudioRequestError(
      typeof data?.error === "string"
        ? data.error
        : "The workspace could not complete this request.",
      response.status,
      typeof data?.code === "string" ? data.code : undefined,
    );
  }
  const result = data && read(data);
  if (!result)
    throw new StudioRequestError(
      "The workspace response could not be verified.",
    );
  return result;
}

function query(workspaceId: string, caseId?: string, version?: number) {
  const params = new URLSearchParams({ expectedWorkspaceId: workspaceId });
  if (caseId) params.set("caseId", caseId);
  if (version) params.set("version", String(version));
  return `${endpoint}?${params}`;
}

function readRecord(data: Record<string, unknown>) {
  const record = data.record as StudioRecord | undefined;
  if (
    record?.id &&
    typeof record.version === "number" &&
    record.plan &&
    Array.isArray(record.facts) &&
    Array.isArray(record.result?.findings) &&
    Array.isArray(record.versions)
  ) {
    return record;
  }
}

export function loadStudioCases(workspaceId: string, signal: AbortSignal) {
  return studioRequest(query(workspaceId), {}, signal, (data) =>
    Array.isArray(data.cases) ? (data.cases as StudioCase[]) : undefined,
  );
}

export async function loadStudioRecord(
  workspaceId: string,
  caseId: string,
  version: number | undefined,
  signal: AbortSignal,
) {
  const record = await studioRequest(
    query(workspaceId, caseId, version),
    {},
    signal,
    readRecord,
  );
  if (record.id !== caseId || (version && record.version !== version)) {
    throw new StudioRequestError(
      "The opened case did not match the case requested.",
    );
  }
  return record;
}

export async function saveStudioRecord(
  command: SaveCommand,
  signal: AbortSignal,
) {
  const record = await studioRequest(
    endpoint,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(command),
    },
    signal,
    readRecord,
  );
  if (
    record.id !== command.caseId ||
    record.version !== command.expectedVersion + 1
  ) {
    throw new StudioRequestError(
      "The saved version did not match the requested version.",
    );
  }
  return record;
}
