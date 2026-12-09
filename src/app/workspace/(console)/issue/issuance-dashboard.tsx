"use client";

import {
  ArchiveRestore,
  ChevronDown,
  ChevronRight,
  FileSearch,
  Plus,
  ShieldCheck,
  Users,
} from "lucide-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useContext, useMemo } from "react";

import {
  ProductAccessContext,
  IssuanceWorkspaceGuide,
} from "@/components/products/workspace-product-home";
import { Button } from "@/components/ui/button";
import styles from "@/components/workspace/workspace-dashboard.module.css";
import { WorkspaceSnapshot } from "@/components/workspace/workspace-snapshot";

import {
  documentVerificationPath,
  mergeDocumentHistory,
  type PendingDocument,
} from "./document-input";
import { RecentDocuments } from "./recent-documents";
import {
  documentResumeDestination,
  pendingDocumentPrefix,
  useDocumentHistory,
  usePendingDocuments,
} from "./use-document-history";

const newIssuance = "/workspace/issue?new=1";
const workspaceTools = (mainnet: boolean) => [
  {
    href: documentVerificationPath(undefined, mainnet ? "mainnet" : "sandbox"),
    label: "Verify an issued file",
    description: "Check a PDF, PNG or JPEG using its verification reference.",
    icon: FileSearch,
  },
  {
    href: "/workspace/proof-and-recovery",
    label: "Proof and recovery",
    description:
      "Check an issuance receipt or recover a file from an encrypted backup.",
    icon: ArchiveRestore,
  },
  {
    href: "/workspace/team",
    label: "Manage team",
    description: "Members and invitations",
    icon: Users,
  },
];

export function IssuanceDashboard({
  archiveAvailable,
}: {
  archiveAvailable: boolean;
}) {
  const access = useContext(ProductAccessContext);
  if (
    !access?.owner ||
    !access.statementIssuer ||
    !access.workspaceId
  ) {
    return <IssuanceWorkspaceGuide />;
  }

  return (
    <IssuanceRecords
      key={access.workspaceId}
      workspaceId={access.workspaceId}
      mainnet={access.mainnet}
      archiveAvailable={!access.mainnet && archiveAvailable}
    />
  );
}

function IssuanceRecords({
  workspaceId,
  mainnet,
  archiveAvailable,
}: {
  workspaceId: string;
  mainnet: boolean;
  archiveAvailable: boolean;
}) {
  const router = useRouter();
  const snapshot = usePendingDocuments(pendingDocumentPrefix(workspaceId));
  const { history, reloadHistory } = useDocumentHistory(
    workspaceId,
    "dashboard",
  );
  const documents = useMemo(
    () =>
      history.state === "ready"
        ? mergeDocumentHistory(
            snapshot ? (JSON.parse(snapshot) as PendingDocument[]) : [],
            history.documents,
          )
        : [],
    [history, snapshot],
  );

  return (
    <div className={styles.dashboard}>
      <header className={styles.pageHead}>
        <div>
          <h1>Issuance</h1>
          <p className="max-w-xl">
            Issue documents and images with a verification link. Manage your
            issued files and see which versions are current.
          </p>
        </div>
        <Button asChild>
          <Link href={newIssuance}>
            <Plus aria-hidden="true" /> Issue a file
          </Link>
        </Button>
      </header>

      <div className={styles.workspaceGrid}>
        <div className={styles.mainColumn}>
          <RecentDocuments
            dashboard
            mainnet={mainnet}
            workspaceId={workspaceId}
            documents={documents}
            state={history.state}
            refreshing={history.state === "ready" && history.refreshing}
            archiveAvailable={archiveAvailable}
            actionsDisabled={false}
            onReload={reloadHistory}
            onResume={(document) =>
              router.push(
                documentResumeDestination(workspaceId, document.requestId),
              )
            }
            onIssueReplacement={() => router.push(newIssuance)}
          />
          <section aria-label="Issuance guide" className={styles.guide}>
            <details>
              <summary>
                <span className={styles.guideTitle}>
                  <ShieldCheck size={19} aria-hidden="true" /> How issuance
                  works
                </span>
                <ChevronDown size={16} aria-hidden="true" />
              </summary>
              <ol className={styles.steps}>
                <li>
                  <strong>Review and issue</strong>
                  <p>
                    Choose a purpose, review the original file and create its
                    verification link.
                  </p>
                </li>
                <li>
                  <strong>Send both</strong>
                  <p>
                    Share the original file and its verification link together.
                  </p>
                </li>
                <li>
                  <strong>Check its status</strong>
                  <p>
                    Recipients can check the file, its issuer and its current
                    status.
                  </p>
                </li>
              </ol>
            </details>
          </section>
        </div>
        <aside
          className={styles.sidebar}
          aria-label="Workspace information and tools"
        >
          <WorkspaceSnapshot showSigningLinks={false} />
          <nav aria-label="Workspace tools" className={styles.tools}>
            <h2>Workspace tools</h2>
            {workspaceTools(mainnet).map(({ href, label, description, icon: Icon }) => (
              <Link href={href} key={href}>
                <Icon aria-hidden="true" />
                <span>
                  {label}
                  <small>{description}</small>
                </span>
                <ChevronRight aria-hidden="true" />
              </Link>
            ))}
          </nav>
        </aside>
      </div>
    </div>
  );
}
