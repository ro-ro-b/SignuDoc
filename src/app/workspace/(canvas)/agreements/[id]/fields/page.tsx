import { notFound, redirect } from "next/navigation";

import { PrepareLiveShell } from "@/components/envelopes/prepare-live-shell";
import { getDb } from "@/lib/db/connection";
import {
  readTenantDraftEditor,
  tenantAgreementPath,
} from "@/lib/dual-tenant/fields";
import { readConsoleIdentity } from "@/lib/dual-workspace/page-session";

// The fields of one of the workspace's drafts, in the same editor as any
// envelope's, for the workspace's owner only. The workspace is the
// session's own, never one named in the address bar: another workspace's
// draft reads as not found, and a draft already recorded on Dual, or sent,
// goes back to its agreement's page.

type AgreementFieldsPageProps = { params: Promise<{ id: string }> };

export default async function WorkspaceAgreementFieldsPage({
  params,
}: AgreementFieldsPageProps) {
  const { id } = await params;
  const state = await readConsoleIdentity();

  if (state.state === "unavailable") {
    redirect(tenantAgreementPath(id));
  }

  if (state.state !== "active") {
    if (state.state === "off") {
      notFound();
    }

    redirect(
      state.state === "unfinished"
        ? "/workspace/start"
        : "/workspace/start?mode=sign-in",
    );
  }

  const agreementPath = tenantAgreementPath(id);

  // Editing is the owner's; a teammate sees the agreement itself.
  if (state.identity.role !== "owner") {
    redirect(agreementPath);
  }

  let editor: Awaited<ReturnType<typeof readTenantDraftEditor>> = null;
  let initialState: "error" | undefined;

  try {
    editor = await readTenantDraftEditor(
      getDb(),
      state.identity.workspace.id,
      id,
    );
  } catch {
    initialState = "error";
  }

  if (!initialState) {
    if (!editor) {
      notFound();
    }

    if (!editor.editable) {
      redirect(agreementPath);
    }
  }

  return (
    <PrepareLiveShell
      envelopeId={id}
      initialState={initialState}
      key={id}
      paths={{
        backHref: agreementPath,
        backLabel: "Agreement",
        backSaves: true,
        fieldsUrl: `/api/workspace/agreements/${encodeURIComponent(id)}/fields`,
        nextHref: agreementPath,
        nextLabel: "Save and return",
        stepLabel: "Dual workspace · Fields",
      }}
      record={editor?.editable ? editor.record : undefined}
    />
  );
}
