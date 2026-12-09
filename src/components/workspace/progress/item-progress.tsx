"use client";

import { useEffect, useId, useRef, useState } from "react";
import {
  ArrowRight,
  CircleDot,
  FileCheck2,
  FilePenLine,
  FileSearch,
  FileText,
  GitCommitHorizontal,
  Link2,
  LockKeyhole,
  PenLine,
  ReceiptText,
  RefreshCw,
  Send,
  UserRoundCheck,
  Waypoints,
  type LucideIcon,
} from "lucide-react";
import { dualLabel } from "@/components/layout/dual-wordmark";
import { focusStep, type ProgressView } from "@/lib/workspace-progress/display";
import type {
  ProgressRecord,
  ProgressResult,
  ProgressStep,
} from "@/lib/workspace-progress/types";
import {
  DeliveryDownload,
  Evidence,
  ReferenceDetails,
  RelatedItems,
} from "./evidence";
import { useProgressRead } from "./use-progress-read";
import styles from "./progress.module.css";

const stepLabels = {
  complete: "Complete",
  current: "Current",
  pending: "Pending",
  attention: "Needs attention",
};

const agreementIcons: Partial<Record<string, LucideIcon>> = {
  draft: FilePenLine,
  issued: Link2,
  approval: UserRoundCheck,
  send: Send,
  signatures: PenLine,
  completed: LockKeyhole,
  terminal: LockKeyhole,
};

const whoLabels = {
  workspace: "Your workspace",
  others: "Waiting on others",
  system: "SignuDoc",
};

function stepPresentation(step: ProgressStep, record: ProgressRecord) {
  if (record.kind === "agreement") {
    return {
      title:
        step.id === "draft" && step.title === "Draft"
          ? "Draft preparation"
          : step.title,
      Icon: agreementIcons[step.id] ?? CircleDot,
    };
  }
  switch (step.id) {
    case "requested":
      return { title: step.title, Icon: FileText };
    case "receipt":
      return { title: step.title, Icon: ReceiptText };
    case "next":
      if (step.title === "Optional Dual receipt")
        return { title: "Dual receipt", Icon: ReceiptText };
      return {
        title:
          step.title === "Awaiting reviewer"
            ? "Reviewer invitation"
            : step.title === "In review"
              ? "Private review"
              : step.title,
        Icon: FileSearch,
      };
  }
  return {
    title: step.title,
    Icon: step.refs.some((ref) => ref.kind === "hash")
      ? FileCheck2
      : GitCommitHorizontal,
  };
}

function Milestones({
  record,
  network,
  selected,
  onSelect,
}: Pick<ProgressResult, "record" | "network"> & {
  selected: ProgressStep;
  onSelect: (id: string) => void;
}) {
  const detailId = useId();
  const list = useRef<HTMLOListElement>(null);
  const defaultStep = useRef<HTMLButtonElement>(null);
  const long = record.steps.length > 6;
  const firstVisible = focusStep(record);

  useEffect(() => {
    const node = defaultStep.current;
    const timeline = list.current;
    if (!long || !node || !timeline) return;
    const nodeBottom = node.getBoundingClientRect().bottom;
    const listBottom = timeline.getBoundingClientRect().bottom;
    if (nodeBottom > listBottom) timeline.scrollTop += nodeBottom - listBottom;
  }, [long, firstVisible?.id]);

  return (
    <div className={styles.journey} data-long={long || undefined}>
      <ol
        className={styles.steps}
        aria-label="Milestones"
        ref={list}
        role="list"
      >
        {record.steps.map((step) => {
          const { Icon, title } = stepPresentation(step, record);
          const active = step.id === selected.id;
          const optional =
            step.id === "next" &&
            step.state === "pending" &&
            step.title === "Optional Dual receipt" &&
            !record.next;

          return (
            <li key={step.id}>
              <button
                type="button"
                id={detailId + "-" + step.id}
                ref={firstVisible?.id === step.id ? defaultStep : undefined}
                onClick={() => onSelect(step.id)}
                aria-current={step.state === "current" ? "step" : undefined}
                aria-pressed={active}
                aria-controls={detailId}
                data-state={optional ? "optional" : step.state}
              >
                <span className={styles.marker}>
                  <Icon aria-hidden="true" size={17} strokeWidth={1.8} />
                </span>
                <span className={styles.stepText}>
                  <span>
                    {record.kind === "agreement" && step.id === "issued"
                      ? dualLabel(title)
                      : title}
                  </span>
                  <small>
                    {optional ? "Optional" : stepLabels[step.state]}
                  </small>
                </span>
              </button>
            </li>
          );
        })}
      </ol>
      <div
        id={detailId}
        className={styles.detail}
        role="region"
        aria-labelledby={detailId + "-" + selected.id}
      >
        <p role="status">{selected.description}</p>
        <Evidence refs={selected.refs} network={network} />
      </div>
    </div>
  );
}

function ProgressContent({
  record,
  network,
  related,
  initialView,
  preparationHref,
  hideDeliveryDownload,
}: ProgressResult & {
  initialView: ProgressView;
  preparationHref?: string;
  hideDeliveryDownload?: boolean;
}) {
  const [selectedId, setSelectedId] = useState<string>();
  const responsibility = useRef<HTMLDivElement>(null);
  const selected =
    record.steps.find((step) => step.id === selectedId) ?? focusStep(record);
  const refs = record.refs.filter(
    (ref) =>
      !selected?.refs.some(
        (stepRef) =>
          stepRef.kind === ref.kind &&
          stepRef.label === ref.label &&
          stepRef.value === ref.value,
      ),
  );

  useEffect(() => {
    if (initialView === "next" && window.location.hash === "#item-progress")
      responsibility.current?.focus({ preventScroll: true });
  }, [initialView]);

  return (
    <>
      <div className={styles.overview}>
        <div className={styles.stage}>
          <h3>Current stage</h3>
          <p>{record.stage}</p>
        </div>
        <div
          ref={responsibility}
          className={styles.responsibility}
          tabIndex={initialView === "next" ? -1 : undefined}
          role="group"
          aria-labelledby="item-progress-responsibility"
        >
          <h3 id="item-progress-responsibility">Next action</h3>
          {record.next ? (
            <>
              <p className={styles.nextAction}>{record.next.label}</p>
              <span className={styles.nextActor}>
                {whoLabels[record.next.who]}
              </span>
              {preparationHref && record.next.who === "workspace" && (
                <a className={styles.preparation} href={preparationHref}>
                  View checklist
                  <ArrowRight size={15} aria-hidden="true" />
                </a>
              )}
            </>
          ) : (
            <p className={styles.nextAction}>No action required</p>
          )}
        </div>
      </div>
      {selected && (
        <Milestones
          record={record}
          network={network}
          selected={selected}
          onSelect={setSelectedId}
        />
      )}
      {(refs.length > 0 || Boolean(related?.length)) && (
        <div className={styles.disclosures}>
          <ReferenceDetails
            title={
              record.kind === "job" ? "Job references" : "Agreement references"
            }
            refs={refs}
            network={network}
          />
          {related && (
            <RelatedItems
              items={related}
              kind={record.kind}
              initiallyOpen={initialView === "map"}
            />
          )}
        </div>
      )}
      {record.kind === "job" && record.delivery && !hideDeliveryDownload && (
        <div className={styles.actions}>
          <DeliveryDownload job={record.id} delivery={record.delivery} />
        </div>
      )}
    </>
  );
}

export function ItemProgress({
  id,
  kind,
  network,
  source,
  initialView = "stage",
  preparationHref,
  hideDeliveryDownload,
}: {
  id: string;
  kind: ProgressRecord["kind"];
  network: ProgressResult["network"];
  source: object;
  initialView?: ProgressView;
  preparationHref?: string;
  hideDeliveryDownload?: boolean;
}) {
  const { data, status, refresh } = useProgressRead({
    id,
    kind,
    network,
    source,
  });
  const section = useRef<HTMLElement>(null);

  useEffect(() => {
    if (window.location.hash === "#item-progress")
      section.current?.scrollIntoView({ block: "start" });
  }, [initialView]);

  return (
    <section
      id="item-progress"
      ref={section}
      className={styles.panel}
      aria-labelledby="item-progress-title"
    >
      <header className={styles.head}>
        <h2 id="item-progress-title">
          <Waypoints aria-hidden="true" size={17} strokeWidth={1.9} />
          {kind === "job" ? "Job progress" : "Agreement progress"}
        </h2>
        <button
          type="button"
          className={styles.refresh}
          disabled={status === "loading"}
          aria-label="Refresh progress"
          onClick={refresh}
        >
          <RefreshCw size={15} aria-hidden="true" />
        </button>
      </header>
      {status !== "error" && !data && (
        <p className={styles.notice} role="status">
          Reading progress…
        </p>
      )}
      {status === "error" && (
        <p className={styles.notice} role="alert">
          Progress could not be loaded.{" "}
          <button className={styles.textButton} type="button" onClick={refresh}>
            Try again
          </button>
        </p>
      )}
      {data && (
        <ProgressContent
          key={data.record.id + ":" + initialView}
          {...data}
          initialView={initialView}
          preparationHref={preparationHref}
          hideDeliveryDownload={hideDeliveryDownload}
        />
      )}
    </section>
  );
}
