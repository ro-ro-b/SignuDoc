// Keep the accessible name, selection and printed fallback as ordinary text.
// Apply only to interface copy. IDs, links and signed records keep their bytes.
export function DualWordmark({ text = "Dual" }: { text?: string }) {
  return <span className="dual-wordmark">{text}</span>;
}

export function dualLabel(text: string | null | undefined) {
  if (text == null) return text;
  const parts = text.split(/(?<![\w@/.-])(Dual|DUAL)(?![\w/-]|\.[a-z])/g);
  if (parts.length === 1) return text;
  return <span>{parts.map((part, index) =>
    index % 2 ? <DualWordmark key={index} text={part} /> : part,
  )}</span>;
}

export function DualText({ children }: { children: string }) {
  return dualLabel(children);
}
