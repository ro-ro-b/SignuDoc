"use client";

import { useState, useSyncExternalStore } from "react";

import {
  needsStep,
  noteLimit,
  outcomeLabels,
  participants,
  readWorksheet,
  saveObservation,
  stepLabels,
  summarize,
  type Observation,
  type Outcome,
  type Participant,
  type Step,
} from "@/lib/quote-demo/pilot";
import styles from "./pilot.module.css";

const changedEvent = "signudoc:first-quote-pilot-changed";

function subscribe(onChange: () => void) {
  window.addEventListener("storage", onChange);
  window.addEventListener(changedEvent, onChange);
  return () => {
    window.removeEventListener("storage", onChange);
    window.removeEventListener(changedEvent, onChange);
  };
}

function getSnapshot() {
  try {
    return JSON.stringify(readWorksheet(window.localStorage));
  } catch {
    return null;
  }
}

export default function Worksheet() {
  const raw = useSyncExternalStore<string | null | undefined>(
    subscribe,
    getSnapshot,
    () => undefined,
  );
  const [saveFailed, setSaveFailed] = useState(false);
  if (raw === undefined) {
    return (
      <p className={styles.result} role="status">
        Loading saved observations…
      </p>
    );
  }
  if (raw === null) {
    return (
      <p className={styles.result} role="alert">
        Enable local site storage and reload this page to record observations.
      </p>
    );
  }
  const observations: Observation[] = JSON.parse(raw);
  const result = summarize(observations);

  function update(participant: Participant, observation: Observation) {
    try {
      saveObservation(window.localStorage, participant, observation);
    } catch {
      setSaveFailed(true);
      return;
    }
    setSaveFailed(false);
    window.dispatchEvent(new Event(changedEvent));
  }

  return (
    <section className={styles.sheet} aria-labelledby="observations">
      <h2 id="observations">Facilitator observations</h2>
      <p>
        Watch quietly until they ask for help. Note the first hesitation. A
        completion requires them to sign their own emailed quote on a phone and
        get “File unchanged since sealing” for the signed PDF they downloaded. Any hint
        from another person makes it a completion with help. If the session ends
        before both steps are complete, choose Stopped.
      </p>
      <p id="next-quote-question">
        After the task, ask “What’s the next real quote you’d be willing to send
        this way?” If they answer, record only the type of work.
      </p>
      <p>
        Entries save in this browser only. Leave out names, email addresses,
        invitation links and details that could identify a client or quote.
      </p>
      <div className={styles.result} role="status">
        <strong>
          {result.decision === "pending" && "Decision pending"}
          {result.decision === "widen" && "Widen the pilot"}
          {result.decision === "retest" && "Revise and test again"}
        </strong>
        <span>
          {result.observed} of 5 observed · {result.unaided} completed unaided
          {result.decision !== "pending" &&
            ` · ${result.helped} with help · ${result.stopped} stopped`}
        </span>
        <small>
          Widen after all five sessions if at least four people complete
          unaided.
        </small>
      </div>
      {saveFailed && (
        <p role="alert">
          This browser couldn’t save that change. Check local site storage and
          enter it again.
        </p>
      )}
      {participants.map((participant, index) => {
        const observation = observations[index];
        const { outcome, step, note, nextQuote } = observation;
        return (
          <fieldset key={participant} className={styles.row}>
            <legend>Participant {participant}</legend>
            <div className={styles.fields}>
              <label>
                Outcome
                <select
                  value={outcome}
                  onChange={(event) =>
                    update(participant, {
                      ...observation,
                      outcome: event.target.value as Outcome,
                      step: "",
                    })
                  }
                >
                  {Object.entries(outcomeLabels).map(([value, label]) => (
                    <option value={value} key={value}>
                      {label}
                    </option>
                  ))}
                </select>
              </label>
              {needsStep(outcome) && (
                <label>
                  {outcome === "helped"
                    ? "First point of help"
                    : "Stopping point"}
                  <select
                    required
                    value={step}
                    onChange={(event) =>
                      update(participant, {
                        ...observation,
                        step: event.target.value as Step | "",
                      })
                    }
                  >
                    <option value="">Choose a step to count this entry</option>
                    {Object.entries(stepLabels).map(([value, label]) => (
                      <option value={value} key={value}>
                        {label}
                      </option>
                    ))}
                  </select>
                </label>
              )}
              <label>
                Short note (optional)
                <input
                  type="text"
                  autoComplete="off"
                  maxLength={noteLimit}
                  value={note}
                  onChange={(event) =>
                    update(participant, {
                      ...observation,
                      note: event.target.value,
                    })
                  }
                />
              </label>
              <label className={styles.nextQuote}>
                Next quote (optional)
                <input
                  type="text"
                  autoComplete="off"
                  aria-describedby="next-quote-question"
                  maxLength={noteLimit}
                  value={nextQuote}
                  onChange={(event) =>
                    update(participant, {
                      ...observation,
                      nextQuote: event.target.value,
                    })
                  }
                />
              </label>
            </div>
          </fieldset>
        );
      })}
    </section>
  );
}
