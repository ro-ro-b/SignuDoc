"use client";

import { useRouter } from "next/navigation";
import { useId, useState, type FormEvent } from "react";

import { Button } from "@/components/ui/button";
import { postWorkspace } from "@/components/workspace/workspace-ui";

/** Maps one package to one of this client's own templates. */
export function MapTemplateForm({
  packages,
  relationshipId,
  templates,
}: {
  packages: Array<{
    id: string;
    name: string;
    roleCount: number;
    approval: "none" | "required";
  }>;
  relationshipId: string;
  templates: Array<{
    id: string;
    name: string;
    roleNames: string[];
    approvalRequired: boolean;
    unusable: string | null;
  }>;
}) {
  const router = useRouter();
  const packageField = useId();
  const templateField = useId();
  const usable = templates.filter((template) => !template.unusable);
  const [packageId, setPackageId] = useState(packages[0]?.id ?? "");
  const [templateId, setTemplateId] = useState(usable[0]?.id ?? "");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{
    text: string;
    tone: "danger" | "success";
  } | null>(null);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || !packageId || !templateId) return;

    setBusy(true);
    setMessage(null);

    const answer = await postWorkspace(
      `/api/workspace/provider-console/packages/${packageId}`,
      {
        action: "map",
        relationshipId,
        templateId,
      },
    );

    setBusy(false);

    if (!answer.ok) {
      setMessage({
        text: answer.data?.error ?? "The package was not mapped.",
        tone: "danger",
      });
      return;
    }

    setMessage({ text: "Mapped.", tone: "success" });
    router.refresh();
  }

  if (packages.length === 0 || usable.length === 0) {
    return (
      <p className="text-sm text-(--secondary)">
        {packages.length === 0
          ? "Create a service package first."
          : "None of this client’s templates can be used for a handoff yet."}
      </p>
    );
  }

  const label = "block text-[0.8125rem] font-semibold text-(--secondary)";

  return (
    <form
      className="grid gap-3 md:grid-cols-[1fr_1fr_auto] md:items-end"
      onSubmit={submit}
    >
      <div className="space-y-1.5">
        <label className={label} htmlFor={packageField}>
          Package
        </label>
        <select
          className="field-input"
          id={packageField}
          onChange={(event) => setPackageId(event.target.value)}
          value={packageId}
        >
          {packages.map((pkg) => (
            <option key={pkg.id} value={pkg.id}>
              {pkg.name} ({pkg.roleCount}{" "}
              {pkg.roleCount === 1 ? "role" : "roles"}
              {pkg.approval === "required" ? ", approval" : ""})
            </option>
          ))}
        </select>
      </div>
      <div className="space-y-1.5">
        <label className={label} htmlFor={templateField}>
          The client&apos;s template
        </label>
        <select
          className="field-input"
          id={templateField}
          onChange={(event) => setTemplateId(event.target.value)}
          value={templateId}
        >
          {usable.map((template) => (
            <option key={template.id} value={template.id}>
              {template.name} ({template.roleNames.join(", ")}
              {template.approvalRequired ? "; approval" : ""})
            </option>
          ))}
        </select>
      </div>
      <Button disabled={busy} type="submit">
        {busy ? "Mapping…" : "Map"}
      </Button>
      {message && (
        <p
          className={`md:col-span-3 text-sm ${message.tone === "danger" ? "text-(--danger)" : "text-(--success)"}`}
          role={message.tone === "danger" ? "alert" : "status"}
        >
          {message.text}
        </p>
      )}
    </form>
  );
}

/** Prepares a draft for a client's owner to review and start themselves. */
export function PrepareHandoffForm({
  clients,
  packageId,
  titlePrefix,
}: {
  clients: Array<{
    relationshipId: string;
    name: string;
    templateName: string;
  }>;
  packageId: string;
  titlePrefix: string;
}) {
  const router = useRouter();
  const clientField = useId();
  const referenceField = useId();
  const noteField = useId();
  const [relationshipId, setRelationshipId] = useState(
    clients[0]?.relationshipId ?? "",
  );
  const [reference, setReference] = useState("");
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{
    text: string;
    tone: "danger" | "success";
  } | null>(null);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || !relationshipId) return;

    setBusy(true);
    setMessage(null);

    const answer = await postWorkspace(
      `/api/workspace/provider-console/packages/${packageId}`,
      {
        action: "prepare",
        note: note.trim() ? note : null,
        reference: reference.trim() ? reference : null,
        relationshipId,
      },
    );

    setBusy(false);

    if (!answer.ok) {
      setMessage({
        text: answer.data?.error ?? "Nothing was prepared.",
        tone: "danger",
      });
      return;
    }

    setReference("");
    setNote("");
    setMessage({
      text: "Prepared. The client’s owner will find it under Service providers in their workspace.",
      tone: "success",
    });
    router.refresh();
  }

  if (clients.length === 0) {
    return (
      <p className="text-sm text-(--secondary)">
        Map this package to a client&apos;s template first, from that
        client&apos;s page.
      </p>
    );
  }

  const label = "block text-[0.8125rem] font-semibold text-(--secondary)";
  const chosen = clients.find(
    (client) => client.relationshipId === relationshipId,
  );

  return (
    <form className="space-y-4" onSubmit={submit}>
      <div className="grid gap-4 md:grid-cols-2">
        <div className="space-y-1.5">
          <label className={label} htmlFor={clientField}>
            Client
          </label>
          <select
            className="field-input"
            id={clientField}
            onChange={(event) => setRelationshipId(event.target.value)}
            value={relationshipId}
          >
            {clients.map((client) => (
              <option key={client.relationshipId} value={client.relationshipId}>
                {client.name}
              </option>
            ))}
          </select>
          {chosen && (
            <p className="text-xs text-(--tertiary)">
              From their template “{chosen.templateName}”.
            </p>
          )}
        </div>
        <div className="space-y-1.5">
          <label className={label} htmlFor={referenceField}>
            Quote or job reference (optional)
          </label>
          <input
            className="field-input"
            id={referenceField}
            maxLength={32}
            onChange={(event) => setReference(event.target.value)}
            placeholder="e.g. QT-1042"
            value={reference}
          />
          <p className="text-xs text-(--tertiary)">
            Draft title: “
            {reference.trim()
              ? `${titlePrefix} · ${reference.trim()}`
              : titlePrefix}
            ”
          </p>
        </div>
      </div>
      <div className="space-y-1.5">
        <label className={label} htmlFor={noteField}>
          Note for the client&apos;s owner (optional)
        </label>
        <textarea
          className="field-input min-h-20"
          id={noteField}
          maxLength={500}
          onChange={(event) => setNote(event.target.value)}
          value={note}
        />
      </div>
      <p className="text-xs leading-5 text-(--tertiary)">
        Nothing is created in the client&apos;s workspace until their owner
        starts it. They name the guests, and recording, sending, fees and
        approvals stay with them.
      </p>
      <div className="flex flex-wrap items-center gap-3">
        <Button disabled={busy} type="submit">
          {busy ? "Preparing…" : "Prepare for the client"}
        </Button>
        {message && (
          <p
            className={`text-sm ${message.tone === "danger" ? "text-(--danger)" : "text-(--success)"}`}
            role={message.tone === "danger" ? "alert" : "status"}
          >
            {message.text}
          </p>
        )}
      </div>
    </form>
  );
}
