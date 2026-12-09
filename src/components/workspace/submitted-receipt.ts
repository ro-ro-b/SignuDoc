class ReceiptReview extends Error {}

// Continue only the action whose private journal produced the initial 202.
export async function followSubmittedReceipt(
  response: Response,
  signal: AbortSignal,
  onChecking: () => void,
  transport: typeof fetch = fetch,
  delay = (ms: number, s: AbortSignal) =>
    new Promise<void>((resolve, reject) => {
      const abort = () => {
        clearTimeout(timer);
        reject(s.reason);
      };
      const timer = setTimeout(() => {
        s.removeEventListener("abort", abort);
        resolve();
      }, ms);
      if (s.aborted) abort();
      else s.addEventListener("abort", abort, { once: true });
    }),
) {
  if (response.status !== 202) return response;
  const { code, check } = await response.json();
  if (
    code !== "native_receipt_pending" ||
    !check ||
    !["intake", "negotiations"].includes(check.area) ||
    !/^[0-9a-f-]{36}$/.test(check.id) ||
    !Number.isSafeInteger(check.until) ||
    typeof check.proof !== "string"
  )
    throw new ReceiptReview("Review the saved action before continuing.");
  const url = "/api/workspace/" + check.area + "/" + check.id;
  const method = check.kind === "proposal" ? "PATCH" : "POST";
  const timeout = AbortSignal.timeout(45_000);
  const bounded = AbortSignal.any([signal, timeout]);
  const send = (action: string) =>
    transport(action === "read_receipt" ? url + "/receipt" : url, {
      method,
      cache: "no-store",
      signal: bounded,
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        action,
        kind: check.kind,
        reference: check.reference,
        check: { until: check.until, proof: check.proof },
      }),
    });
  onChecking();
  try {
    for (const ms of [900, 1400, 2200, 3300, 4800, 6500, 8500]) {
      await delay(ms, bounded);
      const read = await send("read_receipt");
      if (read.status === 202) {
        const next = await read.json();
        if (
          next.code !== code ||
          next.check?.proof !== check.proof ||
          next.check?.until !== check.until
        )
          throw new ReceiptReview(
            "The saved action changed. Review it before continuing.",
          );
        continue;
      }
      if (!read.ok)
        throw new ReceiptReview(
          "Review the saved action. Its receipt could not be confirmed.",
        );
      const result = await read.json();
      if (result.confirmed !== true)
        throw new ReceiptReview("Review the saved action before continuing.");
      if (check.kind === "exercise") return await send("finish_draft");
      if (check.area === "negotiations")
        return await transport(url, { cache: "no-store", signal: bounded });
      return Response.json(result);
    }
  } catch (error) {
    if (signal.aborted) throw error;
    if (error instanceof ReceiptReview) throw error;
  }
  throw Error(
    "The receipt is still unconfirmed. Review the saved action to check again.",
  );
}
