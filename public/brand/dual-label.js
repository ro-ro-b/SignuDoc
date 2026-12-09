// Render verifier interface copy as text nodes. Names, file bytes, URLs and
// fields read from a receipt have their own unmodified rendering paths.
export function setDualLabel(element, text) {
  const parts = String(text).split(/(?<![\w@/.-])(Dual|DUAL)(?![\w/-]|\.[a-z])/g);
  element.replaceChildren(...parts.map((part, i) => {
    if (!(i % 2)) return document.createTextNode(part);
    const wordmark = document.createElement("span");
    wordmark.className = "dual-wordmark";
    wordmark.textContent = part;
    return wordmark;
  }));
}
