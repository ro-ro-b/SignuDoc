"use client";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { Button } from "@/components/ui/button";
export function PaymentAccess({ id, token }: { id: string; token: string }) {
  const router = useRouter();
  const [code, setCode] = useState(""),
    [sent, setSent] = useState(false),
    [busy, setBusy] = useState(false),
    [error, setError] = useState("");
  async function check(verify: boolean) {
    setBusy(true);
    setError("");
    try {
      const r = await fetch(
          "/api/signing/" + encodeURIComponent(token) + "/payment",
          {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(
              verify ? { action: "verify", code } : { action: "request" },
            ),
          },
        ),
        v = await r.json();
      if (!r.ok) throw new Error(v.error);
      if (verify) router.push("/payments/" + id);
      else setSent(true);
    } catch (e) {
      setError(
        e instanceof Error ? e.message : "Verification could not be completed.",
      );
    } finally {
      setBusy(false);
    }
  }
  return (
    <section className="panel mx-auto my-4 max-w-lg space-y-3 p-5">
      <h2 className="font-semibold">Agreement payment</h2>
      <Link className="underline" href={"/payments/" + id}>
        Open your test payment
      </Link>
      <p>
        On a different browser or after your verification expires, request a
        code at your signing email.
      </p>
      <Button variant="outline" disabled={busy} onClick={() => check(false)}>
        Email a payment access code
      </Button>
      {sent && (
        <>
          <label className="block">
            Six-digit code
            <input
              className="block rounded border p-2"
              inputMode="numeric"
              autoComplete="one-time-code"
              value={code}
              maxLength={6}
              onChange={(e) => setCode(e.target.value)}
            />
          </label>
          <Button
            disabled={busy || code.length !== 6}
            onClick={() => check(true)}
          >
            Verify payment access
          </Button>
        </>
      )}
      {error && <p role="alert">{error}</p>}
    </section>
  );
}
