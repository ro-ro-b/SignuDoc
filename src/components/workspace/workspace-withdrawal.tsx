"use client";

import { DualText } from "@/components/layout/dual-wordmark";

import { useId, useState } from "react";

import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import type { TenantAgreementView } from "@/lib/dual-tenant/view";

type Withdrawal = NonNullable<TenantAgreementView["withdrawal"]>;

const STATUS_COPY: Record<Withdrawal["state"], string> = {
  available:
    "Withdrawing stops this agreement for good: no guest can open, sign or decline it after that. Its document and the signatures already taken stay exactly as they are. Guests are not emailed.",
  pending:
    "Withdrawn. Dual is confirming it; until then no guest can open, sign or decline it.",
  withdrawn:
    "Withdrawn by its owner, as Dual confirms. This agreement is closed for signing.",
};

/**
 * The owner's withdrawal of a sent agreement: what it means, where it
 * stands, and (for the owner, while it is out) the one confirmed button.
 */
export function WorkspaceWithdrawal({
  busy,
  onWithdraw,
  withdrawal,
}: {
  busy: boolean;
  onWithdraw: () => void;
  withdrawal: TenantAgreementView["withdrawal"] | undefined;
}) {
  const confirmId = useId();
  const [understood, setUnderstood] = useState(false);

  if (!withdrawal || (withdrawal.state === "available" && !withdrawal.canWithdraw)) {
    return null;
  }

  return (
    <section className="well space-y-3 p-5" aria-label="Withdrawal">
      <div className="space-y-1" role="status">
        <h2 className="text-[0.9375rem] font-bold text-(--fg)">
          {withdrawal.state === "available" ? "Withdraw agreement" : "Withdrawn"}
        </h2>
        <p className="text-sm leading-6 text-(--secondary)">
          {STATUS_COPY[withdrawal.state]}
        </p>
        {withdrawal.objectId ? (
          <p className="break-all font-mono text-xs text-(--secondary)"><DualText>
            Dual withdrawal object · </DualText>{withdrawal.objectId}
          </p>
        ) : null}
      </div>
      {withdrawal.state === "available" ? (
        <Dialog onOpenChange={() => setUnderstood(false)}>
          <DialogTrigger asChild>
            <Button disabled={busy} type="button" variant="outline">
              Withdraw agreement
            </Button>
          </DialogTrigger>
          <DialogContent>
            <DialogHeader>
              <DialogTitle>Withdraw this agreement?</DialogTitle>
              <DialogDescription><DualText>
                Dual will record your withdrawal of this exact agreement. It is
                final: guests can no longer sign it, and it cannot be sent
                again. Nothing about the document or the signatures already
                taken changes.
              </DualText></DialogDescription>
            </DialogHeader>
            <label
              className="flex items-start gap-2 text-sm leading-6 text-(--fg)"
              htmlFor={confirmId}
            >
              <input
                checked={understood}
                className="mt-1.5"
                id={confirmId}
                onChange={(event) => setUnderstood(event.target.checked)}
                type="checkbox"
              />
              I understand this withdrawal is final.
            </label>
            <DialogFooter>
              <DialogClose asChild>
                <Button type="button" variant="outline">
                  Keep it out for signature
                </Button>
              </DialogClose>
              <DialogClose asChild>
                <Button
                  disabled={busy || !understood}
                  onClick={onWithdraw}
                  type="button"
                  variant="destructive"
                ><DualText>
                  Withdraw on Dual
                </DualText></Button>
              </DialogClose>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      ) : null}
    </section>
  );
}
