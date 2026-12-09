import { CircleCheck, Download, FileText } from "lucide-react";
import { acceptedJobHistory } from "@/lib/private-agent-room/accepted-history";
import type { JobEvent, JobRoom } from "@/lib/private-agent-room/protocol";
import { jobRoomSections } from "@/lib/private-agent-room/review";
import styles from "./room.module.css";

export const historyProgressAnchor = "item-progress";

const dayFormat = new Intl.DateTimeFormat("en-AU", { dateStyle: "full" });
const timeFormat = new Intl.DateTimeFormat("en-AU", { timeStyle: "short" });

export function AcceptedJobHistory({
  room,
  busy,
  download,
  showDualReceipt = false,
}: {
  room: JobRoom;
  busy: boolean;
  showDualReceipt?: boolean;
  download: (event: JobEvent) => void;
}) {
  const history = acceptedJobHistory(room);

  return (
    <details className={styles.disclosure} id={historyProgressAnchor}>
      <summary id={jobRoomSections.activity}>Job history</summary>
      <div className={styles.historyContent}>
        <ol className={styles.historyList} role="list">
          {history.map((entry, index) => {
            const date = entry.at === null ? null : new Date(entry.at);
            const day = date?.toDateString();
            const previousAt = history[index - 1]?.at;
            const previousDay =
              previousAt == null
                ? undefined
                : new Date(previousAt).toDateString();
            const delivery = entry.delivery;
            const filename = delivery && String(delivery.body.filename);
            const accepted = entry.acceptedFile && !delivery;

            return (
              <li className={styles.historyEntry} key={entry.id}>
                {date && day !== previousDay && (
                  <p className={styles.historyDate}>{dayFormat.format(date)}</p>
                )}
                <div className={styles.historyRail} aria-hidden="true">
                  {accepted ? (
                    <CircleCheck className={styles.historyAccepted} size={19} />
                  ) : (
                    <span className={styles.historyDot} />
                  )}
                </div>
                <div className={styles.historyEvent}>
                  <div className={styles.historyHeading}>
                    <h3 data-accepted={accepted || undefined}>{entry.title}</h3>
                    {date && (
                      <time dateTime={date.toISOString()}>
                        {timeFormat.format(date)}
                      </time>
                    )}
                  </div>
                  <p className={styles.historyActor}>{entry.actor}</p>
                  {accepted && showDualReceipt && (
                    <a className={styles.historyNetworkLink} href="#accepted-network">
                      {room.role === "buyer" ? "View Dual receipt status" : "View Dual workspace identity"}
                    </a>
                  )}
                  {entry.replyTo && (
                    <p className={styles.historyReply}>
                      Reply to “{entry.replyTo}”
                    </p>
                  )}
                  {entry.detail &&
                    (entry.detailLabel ? (
                      <details className={styles.historyTerms}>
                        <summary>{entry.detailLabel}</summary>
                        <p className={styles.historyDetail}>{entry.detail}</p>
                      </details>
                    ) : (
                      <p className={styles.historyDetail}>{entry.detail}</p>
                    ))}
                  {filename &&
                    delivery &&
                    (entry.acceptedFile ? (
                      <p className={styles.historyFilename}>
                        <FileText size={15} aria-hidden="true" />
                        <span>{filename}</span>
                      </p>
                    ) : (
                      <button
                        type="button"
                        className={styles.historyFile}
                        disabled={busy}
                        onClick={() => download(delivery)}
                        aria-label={`Download ${filename} (${entry.title})`}
                      >
                        <Download size={15} aria-hidden="true" />
                        <span>{filename}</span>
                      </button>
                    ))}
                </div>
              </li>
            );
          })}
        </ol>
      </div>
    </details>
  );
}
