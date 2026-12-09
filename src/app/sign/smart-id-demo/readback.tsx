"use client";
import { useEffect, useState } from "react";
export function DemoReadback({ state }: { state: string }) {
  const [message, setMessage] = useState("Checking your saved signature…"),
    [code, setCode] = useState(""),
    [halt, setHalt] = useState(false);
  useEffect(() => {
    const controller = new AbortController(),
      timeout = AbortSignal.timeout(45000);
    const signal = AbortSignal.any([controller.signal, timeout]);
    let timer: ReturnType<typeof setTimeout>;
    const check = async () => {
      try {
        const r = await fetch(
          "/api/signing/provider/smart-id-demo?state=" +
            encodeURIComponent(state),
          { method: "POST", cache: "no-store", signal },
        );
        const data = await r.json();
        if (r.status === 202 && data.pending === true) {
          if (/^\d{4}$/.test(data.code)) setCode(data.code);
          if (!signal.aborted) timer = setTimeout(check, 1800);
          return;
        }
        if (
          r.ok &&
          data.completed === true &&
          typeof data.path === "string" &&
          /^\/sign\//.test(data.path)
        ) {
          window.location.assign(data.path);
          return;
        }
        throw new Error(data.error ?? "The signature needs review.");
      } catch (error) {
        if (!controller.signal.aborted) {
          setHalt(true);
          setMessage(
            error instanceof Error && !timeout.aborted
              ? error.message
              : "Check the saved session again.",
          );
        }
      }
    };
    timer = setTimeout(check, 0);
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [state]);
  return (
    <div className="space-y-3">
      <p role={halt ? "alert" : "status"}>{message}</p>
      {code && (
        <p>
          Verification code · <strong>{code}</strong>
        </p>
      )}
      {halt && (
        <button className="btn-quiet" onClick={() => location.reload()}>
          Check saved session
        </button>
      )}
    </div>
  );
}
