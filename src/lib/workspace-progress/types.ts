// A read-only projection of existing workspace agreements and private owner jobs.
export type ProgressRef = {
  label: string;
  kind: "hash" | "id" | "object" | "action";
  value: string;
};

export type ProgressStep = {
  id: string;
  title: string;
  state: "complete" | "current" | "pending" | "attention";
  description: string;
  refs: ProgressRef[];
};

export type ProgressRecord = {
  id: string;
  kind: "agreement" | "job";
  title: string;
  stage: string;
  // Null when there is no further work to queue.
  next: { who: "workspace" | "others" | "system"; label: string } | null;
  href: string;
  delivery?: { id: string; sha256: string };
  dualReceipt?: "private" | "available" | "pending" | "published";
  refs: ProgressRef[];
  steps: ProgressStep[];
  // Agreement: final sealed PDF hash. Job: exact, pinned input PDF hashes only.
  agreementHashes: string[];
};

export type ProgressRelated = Pick<
  ProgressRecord,
  "id" | "title" | "kind" | "href"
> & { sha256: string };

export type ProgressResult = {
  record: ProgressRecord;
  related?: ProgressRelated[];
  network: "sandbox" | "mainnet";
};
