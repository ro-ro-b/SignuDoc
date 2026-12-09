"use client";

import { PenLine, RotateCcw, Type } from "lucide-react";
import localFont from "next/font/local";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import type { FormEvent, PointerEvent } from "react";
import type { SampleReceipt } from "@/lib/quote-demo/sample";
import styles from "./quote-experience.module.css";

const signatureFont = localFont({
  src: "../../assets/fonts/GreatVibes-Regular.ttf",
  display: "swap",
  preload: false,
});

const ink = "#272437";
const subscribeToHydration = () => () => undefined;
const clientReady = () => true;
const serverReady = () => false;

function contextFor(canvas: HTMLCanvasElement) {
  const context = canvas.getContext("2d");
  if (!context) throw new Error("Canvas is unavailable");
  return context;
}

// Trim the transparent margins so a small mark has the same placing on paper
// as a mark drawn across the full pad.
function croppedSignature(canvas: HTMLCanvasElement) {
  const { width, height } = canvas;
  const pixels = contextFor(canvas).getImageData(0, 0, width, height).data;
  let left = width;
  let top = height;
  let right = -1;
  let bottom = -1;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (pixels[(y * width + x) * 4 + 3] > 0) {
        left = Math.min(left, x);
        right = Math.max(right, x);
        top = Math.min(top, y);
        bottom = y;
      }
    }
  }
  if (right < left) return null;

  const w = right - left + 1;
  const h = bottom - top + 1;
  const pad = Math.max(3, Math.round(h * 0.06));
  const scale = Math.min(1, 1000 / (w + 2 * pad), 260 / (h + 2 * pad));
  const output = document.createElement("canvas");
  output.width = Math.ceil((w + 2 * pad) * scale);
  output.height = Math.ceil((h + 2 * pad) * scale);
  contextFor(output).drawImage(
    canvas,
    left,
    top,
    w,
    h,
    pad * scale,
    pad * scale,
    w * scale,
    h * scale,
  );
  return output.toDataURL("image/png");
}

async function typedSignature(name: string) {
  const size = 110;
  const font = `${size}px ${signatureFont.style.fontFamily}`;
  await document.fonts.load(font, name);
  const canvas = document.createElement("canvas");
  const context = contextFor(canvas);
  context.font = font;
  const metrics = context.measureText(name);
  const left = Math.ceil(Math.max(0, metrics.actualBoundingBoxLeft));
  const right = Math.ceil(
    Math.max(metrics.width, metrics.actualBoundingBoxRight),
  );
  const ascent = Math.ceil(Math.max(size, metrics.actualBoundingBoxAscent));
  const descent = Math.ceil(
    Math.max(size / 2, metrics.actualBoundingBoxDescent),
  );
  canvas.width = left + right + 16;
  canvas.height = ascent + descent + 16;
  context.font = font;
  context.fillStyle = ink;
  context.fillText(name, left + 8, ascent + 8);
  return croppedSignature(canvas);
}

type PenPoint = { id: number; x: number; y: number };

function pointFor(event: PointerEvent<HTMLCanvasElement>): PenPoint {
  const canvas = event.currentTarget;
  const rect = canvas.getBoundingClientRect();
  return {
    id: event.pointerId,
    x: ((event.clientX - rect.left) / rect.width) * canvas.width,
    y: ((event.clientY - rect.top) / rect.height) * canvas.height,
  };
}

export default function QuoteSignature({
  onSigned,
}: {
  onSigned: (receipt: SampleReceipt, signature: string) => void;
}) {
  // Keep the server-rendered form read-only until React can capture input.
  const hydrated = useSyncExternalStore(
    subscribeToHydration,
    clientReady,
    serverReady,
  );
  const [method, setMethod] = useState<"type" | "draw">("type");
  const [name, setName] = useState("");
  const [hasInk, setHasInk] = useState(false);
  const [busy, setBusy] = useState(false);
  const controlsDisabled = !hydrated || busy;
  const [error, setError] = useState("");
  const pad = useRef<HTMLCanvasElement>(null);
  const stroke = useRef<PenPoint | null>(null);
  const active = useRef(true);

  useEffect(() => {
    active.current = true;
    return () => {
      active.current = false;
    };
  }, []);

  function startStroke(event: PointerEvent<HTMLCanvasElement>) {
    if (
      controlsDisabled ||
      !event.isPrimary ||
      event.button !== 0 ||
      stroke.current
    )
      return;
    event.preventDefault();
    const point = pointFor(event);
    const canvas = event.currentTarget;
    const context = contextFor(canvas);
    canvas.setPointerCapture(point.id);
    context.fillStyle = ink;
    context.beginPath();
    context.arc(point.x, point.y, 3, 0, Math.PI * 2);
    context.fill();
    stroke.current = point;
    setHasInk(true);
    setError("");
  }

  function moveStroke(event: PointerEvent<HTMLCanvasElement>) {
    const previous = stroke.current;
    if (!previous || previous.id !== event.pointerId) return;
    const point = pointFor(event);
    const context = contextFor(event.currentTarget);
    context.strokeStyle = ink;
    context.lineWidth = 6;
    context.lineCap = "round";
    context.beginPath();
    context.moveTo(previous.x, previous.y);
    context.lineTo(point.x, point.y);
    context.stroke();
    stroke.current = point;
  }

  function stopStroke(event: PointerEvent<HTMLCanvasElement>) {
    if (stroke.current?.id !== event.pointerId) return;
    if (event.type === "pointerup") moveStroke(event);
    stroke.current = null;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
  }

  function clearPad() {
    const canvas = pad.current;
    if (canvas) contextFor(canvas).clearRect(0, 0, canvas.width, canvas.height);
    stroke.current = null;
    setHasInk(false);
    setError("");
  }

  const canSign = method === "type" ? Boolean(name.trim()) : hasInk;

  async function sign(event: FormEvent) {
    event.preventDefault();
    if (controlsDisabled || !canSign) return;
    setBusy(true);
    setError("");
    try {
      const signature =
        method === "type"
          ? await typedSignature(name.trim())
          : pad.current && croppedSignature(pad.current);
      if (!active.current) return;
      if (!signature) {
        setError("Add a visible signature, then try again.");
        return;
      }
      const { signSample } = await import("@/lib/quote-demo/sample");
      if (!active.current) return;
      const receipt = await signSample(signature);
      if (active.current) onSigned(receipt, signature);
    } catch {
      if (active.current)
        setError("The browser couldn’t sign this sample. Please try again.");
    } finally {
      if (active.current) setBusy(false);
    }
  }

  return (
    <form onSubmit={sign} className={styles.form} aria-busy={controlsDisabled}>
      <div>
        <h2 className={styles.panelHeading}>Your signature</h2>
        <p className={styles.panelIntro}>
          Use a made-up name or draw your mark.
        </p>
      </div>
      <fieldset className={styles.method} disabled={controlsDisabled}>
        <legend className={styles.srOnly}>Signature method</legend>
        {(["type", "draw"] as const).map((value) => {
          const Icon = value === "type" ? Type : PenLine;
          return (
            <label key={value}>
              <input
                type="radio"
                name="quote-signature-method"
                checked={method === value}
                onChange={() => {
                  setMethod(value);
                  setError("");
                }}
              />
              <span>
                <Icon size={16} aria-hidden="true" />
                {value === "type" ? "Type" : "Draw"}
              </span>
            </label>
          );
        })}
      </fieldset>
      <div hidden={method !== "type"} className={styles.inputGroup}>
        <label className={styles.fieldLabel} htmlFor="quote-demo-name">
          Sample name
        </label>
        <input
          id="quote-demo-name"
          className={styles.nameInput}
          value={name}
          disabled={controlsDisabled}
          autoComplete="off"
          maxLength={64}
          placeholder="e.g. Taylor Reed"
          onChange={(event) => {
            setName(event.target.value);
            setError("");
          }}
        />
        <div aria-hidden="true" className={styles.signaturePreview}>
          {name.trim() ? (
            <span className={signatureFont.className}>{name.trim()}</span>
          ) : (
            <span className={styles.padHint}>Signature preview</span>
          )}
        </div>
      </div>
      <div
        hidden={method !== "draw"}
        className={styles.inputGroup}
        inert={controlsDisabled}
      >
        <div className={styles.drawLabel}>
          <span className={styles.fieldLabel}>Draw your signature</span>
          <button
            type="button"
            className={styles.clear}
            disabled={!hasInk || controlsDisabled}
            onClick={clearPad}
          >
            <RotateCcw size={13} aria-hidden="true" /> Clear
          </button>
        </div>
        <div className={styles.drawSurface}>
          <canvas
            ref={pad}
            className={styles.drawPad}
            width="800"
            height="310"
            aria-label="Signature drawing area. You can also select Type to use a keyboard."
            onPointerDown={startStroke}
            onPointerMove={moveStroke}
            onPointerUp={stopStroke}
            onPointerCancel={stopStroke}
            onLostPointerCapture={stopStroke}
          >
            Select Type to sign using a keyboard.
          </canvas>
          {!hasInk && (
            <span aria-hidden="true" className={styles.padHint}>
              Draw with your finger or mouse
            </span>
          )}
        </div>
      </div>
      {error && (
        <p role="alert" className={styles.error}>
          {error}
        </p>
      )}
      <button
        className={styles.primary}
        type="submit"
        disabled={!canSign || controlsDisabled}
      >
        {busy ? "Signing…" : "Sign sample quote"}
      </button>
      <p className={styles.privacy} role="status">
        {hydrated
          ? "Your signature stays on this device."
          : "Loading signing tools…"}
      </p>
    </form>
  );
}
