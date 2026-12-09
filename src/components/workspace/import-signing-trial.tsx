"use client";

import { useState, type Dispatch, type SetStateAction } from "react";
import { SigningLiveShell } from "@/components/signing/signing-live-shell";
import type { FieldPlacement, SigningSubmission } from "@/lib/schemas/field";
import type {
  SigningPayload,
  SigningVisibleField,
} from "@/lib/schemas/signing";

type Role = { id: string; name: string; routingOrder: number };
type Pages = { widthPt: number; heightPt: number }[];

export type RehearsalProgress = {
  completed: string[];
  answers: SigningVisibleField[];
};

export function ImportSigningTrial({
  title,
  pdf,
  url,
  pages,
  roles,
  fields,
  progress,
  onProgress,
  onBack,
}: {
  title: string;
  pdf: File;
  url: string;
  pages: Pages;
  roles: Role[];
  fields: FieldPlacement[];
  progress: RehearsalProgress;
  onProgress: Dispatch<SetStateAction<RehearsalProgress>>;
  onBack: () => void;
}) {
  const { answers, completed } = progress;
  const [activeId, setActive] = useState<string | null>(() => {
    if (completed.length) return null;
    const first = roles.filter(
      (role) => role.routingOrder === roles[0]?.routingOrder,
    );
    return first.length === 1 ? first[0].id : null;
  });
  const [pdfError, setPdfError] = useState("");
  const [downloading, setDownloading] = useState(false);
  const remaining = roles.filter((role) => !completed.includes(role.id));
  const eligible = remaining.filter(
    (role) => role.routingOrder === remaining[0]?.routingOrder,
  );
  const active = eligible.find((role) => role.id === activeId);
  const steps = [...new Set(roles.map((role) => role.routingOrder))];
  const onExit = () => {
    onBack();
    window.scrollTo(0, 0);
  };

  async function download() {
    setDownloading(true);
    setPdfError("");
    try {
      const { rehearsalPdf } = await import("@/lib/docusign-import/trial-pdf");
      const file = await rehearsalPdf(pdf, answers),
        href = URL.createObjectURL(file);
      const link = document.createElement("a");
      link.href = href;
      link.download = file.name;
      link.click();
      setTimeout(() => URL.revokeObjectURL(href), 30000);
    } catch {
      setPdfError(
        "The practice PDF could not be downloaded. Your answers are still here.",
      );
    } finally {
      setDownloading(false);
    }
  }

  if (!active || !url)
    return (
      <section className="panel mx-auto max-w-2xl space-y-5" aria-live="polite">
        <h1 className="text-2xl font-extrabold">
          {!remaining.length
            ? "Signing rehearsal complete"
            : "Signing rehearsal"}
        </h1>
        <p>{title}</p>
        <ol className="divide-y divide-(--border)">
          {roles.map((role) => (
            <li
              className="flex flex-wrap items-center justify-between gap-2 py-3"
              key={role.id}
            >
              <div>
                <span className="text-sm text-(--secondary)">
                  Step {steps.indexOf(role.routingOrder) + 1}
                </span>
                <p className="font-semibold">{role.name}</p>
              </div>
              {completed.includes(role.id) ? (
                <span className="font-semibold text-emerald-800">
                  Practice signed
                </span>
              ) : eligible.some((item) => item.id === role.id) ? (
                <button
                  className="btn-primary"
                  type="button"
                  onClick={() => setActive(role.id)}
                >
                  Try as {role.name}
                </button>
              ) : (
                <span className="text-sm text-(--secondary)">
                  Waiting for the previous step
                </span>
              )}
            </li>
          ))}
        </ol>
        {!remaining.length && (
          <p className="text-sm text-(--secondary)">
            The practice copy contains the answers from each signing step.
          </p>
        )}
        {pdfError && <p role="alert">{pdfError}</p>}
        <div className="flex flex-wrap gap-3">
          {!remaining.length && (
            <button
              className="btn-primary"
              disabled={downloading}
              onClick={download}
            >
              {downloading ? "Preparing PDF…" : "Download practice PDF"}
            </button>
          )}
          <button type="button" className="btn-quiet" onClick={onExit}>
            Back to import review
          </button>
        </div>
      </section>
    );
  const record: SigningPayload = {
    consentUrl: "",
    declineUrl: "",
    submitUrl: "",
    progressUrl: undefined,
    consentedAt: null,
    state: "ready",
    envelopeId: "practice",
    envelopeTitle: title,
    senderName: "Import rehearsal",
    documentUrl: url,
    signer: {
      id: active.id,
      name: active.name,
      email: "practice@example.invalid",
      order: active.routingOrder,
    },
    disclosure: {
      version: "practice",
      sections: [
        {
          heading: "Practice on this copy",
          text: "Use fictional details to test this role’s fields. Your answers stay in this browser and invitations are disabled during rehearsal.",
        },
      ],
      statement: "I want to try this role on a practice copy.",
    },
    pages: pages.map((p, i) => ({ ...p, pageNumber: i + 1 })),
    pageCount: pages.length,
    visibleFields: answers,
    currentSignerFields: fields
      .map((f, i) => ({ ...f, id: `field-${i + 1}`, signerName: active.name }))
      .filter((f) => f.signerId === active.id),
  };
  function finish(submission: SigningSubmission) {
    const time = Math.floor(Date.now() / 1000);
    const visible = record.currentSignerFields.flatMap((f) => {
      const value = submission.fields.find((x) => x.fieldId === f.id);
      if (!value && f.type !== "date") return [];
      return [
        {
          ...f,
          submittedAt: time,
          value:
            f.type === "date"
              ? new Date(time * 1000).toLocaleDateString()
              : value && "value" in value
                ? value.value
                : null,
          checked: value && "checked" in value ? value.checked : null,
          inputMethod:
            value && "inputMethod" in value ? value.inputMethod : null,
          imageDataUrl:
            value && "imageDataUrl" in value ? value.imageDataUrl : null,
        } satisfies SigningVisibleField,
      ];
    });
    onProgress((prior) =>
      prior.completed.includes(record.signer.id)
        ? prior
        : {
            answers: [...prior.answers, ...visible],
            completed: [...prior.completed, record.signer.id],
          },
    );
    setActive(null);
    window.scrollTo(0, 0);
  }
  return (
    <div>
      <p className="mx-auto max-w-6xl rounded-lg bg-(--accent-soft) px-4 py-2 text-sm font-semibold text-(--accent-ink)">
        Signing rehearsal · Step {steps.indexOf(active.routingOrder) + 1} of{" "}
        {steps.length} · {active.name}
      </p>
      <SigningLiveShell
        key={active.id}
        record={record}
        rehearsal={{ finish, exit: onExit }}
      />
    </div>
  );
}
