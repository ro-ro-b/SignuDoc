import { setTimeout as pause } from "node:timers/promises";

export const settlementPath = "/api/internal/dual-tenant/settlement";

export async function runLocalSettlement(
  origin,
  secret,
  signal,
  {
    fetchRun = fetch,
    wait = (signal) => pause(30_000, undefined, { signal }),
    report = console.warn,
  } = {},
) {
  const url = new URL(settlementPath, origin);
  while (!signal.aborted) {
    try {
      const response = await fetchRun(url, {
        method: "POST",
        headers: { authorization: `Bearer ${secret}` },
        redirect: "error",
        cache: "no-store",
        signal: AbortSignal.any([signal, AbortSignal.timeout(300_000)]),
      });
      await response.body?.cancel();
      if (!response.ok) report(`[install] Agreement settlement returned HTTP ${response.status}.`);
    } catch {
      if (!signal.aborted) report("[install] Agreement settlement could not be checked.");
    }
    try {
      await wait(signal);
    } catch {
      if (!signal.aborted) report("[install] Agreement settlement scheduling stopped.");
      return;
    }
  }
}
