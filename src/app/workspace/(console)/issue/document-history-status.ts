import { fetchDocumentStatus, type DocumentStatus } from "./document-status.ts";

type Check = {
  reference: string;
  signal: AbortSignal;
  report: (value: DocumentStatus | null) => void;
};

const concurrentChecks = 2;

export function createHistoryStatusQueue(read = fetchDocumentStatus) {
  const waiting = new Map<Check, () => boolean>();
  let active = 0;

  function drain() {
    for (const [check, remove] of waiting) {
      if (active >= concurrentChecks) return;
      remove();
      const { reference, signal, report } = check;
      if (signal.aborted) continue;

      active++;
      void read(reference, signal)
        .then(
          (value) => {
            if (!signal.aborted) report(value);
          },
          () => {
            if (!signal.aborted) report(null);
          },
        )
        .finally(() => {
          active--;
          drain();
        });
    }
  }

  return (check: Check) => {
    const remove = () => {
      check.signal.removeEventListener("abort", remove);
      return waiting.delete(check);
    };
    if (check.signal.aborted) return remove;
    check.signal.addEventListener("abort", remove, { once: true });
    waiting.set(check, remove);
    drain();
    return remove;
  };
}
