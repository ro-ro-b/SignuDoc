import { useEffect, useState } from "react";
import { ArrowRight, BookOpen, ChevronRight } from "lucide-react";
import {
  maxPlaybooks,
  playbookFromDraft,
  readPlaybooks,
  starterPlaybooks,
  type Playbook,
} from "@/lib/agent-job-requests/playbooks";
import type { RequestDraft } from "../../../scripts/agent-private-jobs/request-draft.mjs";
import styles from "./request.module.css";

export function useJobPlaybooks(key: string | null) {
  const [saved, setSaved] = useState<Playbook[]>([]);
  useEffect(() => {
    if (!key) return;
    let active = true;
    function read() {
      if (!active) return;
      try {
        setSaved(readPlaybooks(localStorage.getItem(key!)));
      } catch {
        setSaved([]);
      }
    }
    function sync(event: StorageEvent) {
      if (event.key === key || event.key === null) read();
    }
    queueMicrotask(read);
    window.addEventListener("storage", sync);
    return () => {
      active = false;
      window.removeEventListener("storage", sync);
    };
  }, [key]);

  function change(update: (playbooks: Playbook[]) => Playbook[]) {
    if (!key) throw Error("Sign in as the workspace owner to save a playbook.");
    let current: Playbook[];
    try {
      current = readPlaybooks(localStorage.getItem(key));
    } catch {
      throw Error("This browser could not read the saved playbooks.");
    }
    const next = update(current);
    try {
      if (next.length) localStorage.setItem(key, JSON.stringify(next));
      else localStorage.removeItem(key);
    } catch {
      throw Error("This browser could not save the playbooks.");
    }
    setSaved(next);
  }
  return { saved, change };
}

type ChangePlaybooks = ReturnType<typeof useJobPlaybooks>["change"];

export function JobPlaybooks({
  saved,
  disabled,
  replacesDraft,
  onChoose,
  onChange,
}: {
  saved: Playbook[];
  disabled: boolean;
  replacesDraft: boolean;
  onChoose: (playbook: Playbook) => void;
  onChange: ChangePlaybooks;
}) {
  const [selection, setSelection] = useState<Playbook | null>(null);
  const [confirm, setConfirm] = useState(false);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const selected =
    selection &&
    [...starterPlaybooks, ...saved].find(({ id }) => id === selection.id);

  return (
    <section className={styles.playbooks} aria-labelledby="playbook-library">
      <div className={styles.sectionTitle}>
        <BookOpen size={18} aria-hidden="true" />
        <h2 id="playbook-library">Job playbooks</h2>
      </div>
      <p className={styles.note}>
        Start with a brief, deliverable and acceptance criteria you can edit for
        this job.
      </p>
      <div className={styles.playbookOptions}>
        {starterPlaybooks.map((playbook) => (
          <button
            key={playbook.id}
            type="button"
            className={styles.playbookOption}
            aria-pressed={selected?.id === playbook.id}
            disabled={disabled}
            onClick={() => {
              setSelection(playbook);
              setConfirm(false);
              setNotice("");
              setError("");
            }}
          >
            <span>
              <strong>{playbook.name}</strong>
              <span>{playbook.description}</span>
            </span>
            <ChevronRight size={17} aria-hidden="true" />
          </button>
        ))}
      </div>
      {saved.length > 0 && (
        <label className={styles.label}>
          Your saved playbooks
          <select
            disabled={disabled}
            value={
              saved.some(({ id }) => id === selected?.id) ? selected!.id : ""
            }
            onChange={(event) => {
              setSelection(
                saved.find(({ id }) => id === event.target.value) ?? null,
              );
              setConfirm(false);
              setNotice("");
              setError("");
            }}
          >
            <option value="">Choose a saved playbook</option>
            {saved.map(({ id, name }) => (
              <option key={id} value={id}>
                {name}
              </option>
            ))}
          </select>
        </label>
      )}
      {selected && (
        <div className={styles.playbookPreview}>
          <h3>{selected.name}</h3>
          <p className={styles.note}>{selected.brief.deliverable}</p>
          {confirm && replacesDraft && (
            <p role="status" className={styles.note}>
              Using this playbook will replace your current draft.
            </p>
          )}
          <div className={styles.actions}>
            <button
              type="button"
              className={styles.primary}
              onClick={() => {
                if (replacesDraft && !confirm) setConfirm(true);
                else onChoose(selected);
              }}
            >
              {confirm && replacesDraft
                ? "Replace current draft"
                : "Use this playbook"}{" "}
              <ArrowRight size={16} aria-hidden="true" />
            </button>
            {confirm && replacesDraft && (
              <button
                type="button"
                className={styles.secondary}
                onClick={() => setConfirm(false)}
              >
                Keep current draft
              </button>
            )}
            {saved.some(({ id }) => id === selected.id) && (
              <button
                type="button"
                className={styles.textButton}
                onClick={() => {
                  try {
                    onChange((list) =>
                      list.filter(({ id }) => id !== selected.id),
                    );
                    setSelection(null);
                    setNotice(`${selected.name} removed from this browser.`);
                    setError("");
                  } catch (failure) {
                    setError((failure as Error).message);
                  }
                }}
              >
                Remove saved playbook
              </button>
            )}
          </div>
        </div>
      )}
      {error && (
        <p role="alert" className={styles.error}>
          {error}
        </p>
      )}
      {notice && (
        <p role="status" className={styles.note}>
          {notice}
        </p>
      )}
    </section>
  );
}

export function SaveJobPlaybook({
  draft,
  saved,
  onChange,
}: {
  draft: RequestDraft;
  saved: Playbook[];
  onChange: ChangePlaybooks;
}) {
  const [name, setName] = useState("");
  const [status, setStatus] = useState<{
    message: string;
    error: boolean;
  } | null>(null);
  const match = saved.find(
    (item) => item.name.toLowerCase() === name.trim().toLowerCase(),
  );
  function save() {
    try {
      const copy = playbookFromDraft(
        match?.id ?? crypto.randomUUID(),
        name,
        draft,
      );
      onChange((list) => {
        const sameName = list.find(
          (item) => item.name.toLowerCase() === copy.name.toLowerCase(),
        );
        if (sameName && sameName.id !== match?.id) {
          throw Error(
            "That name was saved in another tab. Review it before updating.",
          );
        }
        if (list.length >= maxPlaybooks && !sameName) {
          throw Error(
            `Keep up to ${maxPlaybooks} saved playbooks. Remove one before adding another.`,
          );
        }
        return [copy, ...list.filter(({ id }) => id !== copy.id)];
      });
      setStatus({
        message: `${copy.name} saved in this browser.`,
        error: false,
      });
    } catch (failure) {
      setStatus({ message: (failure as Error).message, error: true });
    }
  }
  return (
    <details
      className={styles.chat}
      onToggle={(event) => {
        if (event.currentTarget.open && !name)
          setName(draft.title.slice(0, 80));
      }}
    >
      <summary>Save this brief as a playbook</summary>
      <p className={styles.note}>
        Saved in this browser for this workspace. Your title, brief,
        deliverable, criteria and work type are included. Remove sensitive or
        job-specific text before saving.
      </p>
      <label className={styles.label}>
        Playbook name
        <input
          maxLength={80}
          value={name}
          onChange={(event) => {
            setName(event.target.value);
            setStatus(null);
          }}
          onKeyDown={(event) => {
            if (event.key === "Enter") {
              event.preventDefault();
              save();
            }
          }}
        />
      </label>
      <button type="button" className={styles.secondary} onClick={save}>
        {match ? "Update playbook" : "Save playbook"}
      </button>
      {status && (
        <p
          role={status.error ? "alert" : "status"}
          className={status.error ? styles.error : styles.note}
        >
          {status.message}
        </p>
      )}
    </details>
  );
}
