import { useEffect, useState } from "react";
import {
  privateSeller,
  readVerifiedDeliveryFile,
} from "@/lib/private-agent-room/browser";
import {
  acceptedFileExcerpt,
  canExcerptDelivery,
} from "@/lib/private-agent-room/file-excerpt";
import type { JobRoom } from "@/lib/private-agent-room/protocol";
import { acceptedDelivery } from "@/lib/private-agent-room/review";

import styles from "./accepted-file-excerpt.module.css";

export function AcceptedFileExcerpt({
  room,
  sellerKey,
}: {
  room: JobRoom;
  sellerKey?: Awaited<ReturnType<typeof privateSeller>>;
}) {
  const { jobId, role } = room;
  const delivery = acceptedDelivery(room);
  const filename = room.receipt?.delivery.filename ?? "";
  const submittedBy = room.brief.sellerName?.trim();
  const [excerpt, setExcerpt] = useState<{
    jobId: string;
    id: string;
    text: string;
  } | null>(null);

  useEffect(() => {
    if (
      !delivery ||
      !canExcerptDelivery(filename) ||
      (role === "seller" && !sellerKey)
    )
      return;
    let current = true;
    // Scans and protected PDFs keep their primary file action when text is unavailable.
    void readVerifiedDeliveryFile(
      jobId,
      delivery,
      role === "seller" ? (sellerKey ?? undefined) : undefined,
    )
      .then((file) =>
        current ? acceptedFileExcerpt(file.filename, file.bytes) : null,
      )
      .then((text) => {
        if (current && text)
          setExcerpt({ jobId, id: delivery.requestId, text });
      })
      .catch(() => {});
    return () => {
      current = false;
    };
  }, [delivery, filename, jobId, role, sellerKey]);

  if (!excerpt || excerpt.jobId !== jobId || excerpt.id !== delivery?.requestId)
    return null;
  return (
    <div className={styles.passage}>
      <p className={styles.source}>
        {submittedBy
          ? `From the file submitted by ${submittedBy}`
          : "From the submitted file"}
        {/\.pdf$/i.test(filename) && " · PDF page 1"}
      </p>
      <blockquote>{excerpt.text}</blockquote>
    </div>
  );
}
