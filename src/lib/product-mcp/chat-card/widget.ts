import { widgetActions } from "./widget-actions.ts";

// Keep these in sync with the installed SignuDoc Sandbox apps. The same list
// is used to validate links in the iframe and to declare redirect origins.
export const cardWidgetLinkOrigins = [
  "https://icbmatrix-signudoc-sandbox.vercel.app",
  "https://signudoc-issuance-sandbox.vercel.app",
  "https://signudoc-agreements-sandbox.vercel.app",
  "https://signudoc-agents-sandbox.vercel.app",
] as const;

export const sandboxWidgetIssuanceOrigin = "https://signudoc-issuance-sandbox.vercel.app";

export function renderCardWidget(
  origins: readonly string[],
  issuerSite: string,
) {
  return String.raw`<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width,initial-scale=1">
    <title>SignuDoc Sandbox</title>
    <style>
      :root {
        color-scheme: light dark;
        --paper: light-dark(#fff, #1e1e27);
        --ink: light-dark(#1c1d2b, #f5f3fa);
        --muted: light-dark(#55596b, #bdbece);
        --line: light-dark(#e4e5ee, #3c3c4d);
        --panel: light-dark(#f7f7fa, #272733);
        --action: light-dark(#4937c8, #c3b7ff);
        --action-ink: light-dark(#fff, #201856);
        --error: light-dark(#992019, #ffb9b3);
        --product: var(--action);
        --product-panel: light-dark(#f0ecff, #372d52);
        font: 14px/1.45 system-ui, sans-serif;
      }
      :root[data-theme="light"] { color-scheme: light; }
      :root[data-theme="dark"] { color-scheme: dark; }
      * { box-sizing: border-box; }
      [hidden] { display: none !important; }
      body { margin: 0; color: var(--ink); }
      main { padding: 1px; }
      article {
        background: var(--paper);
        border: 1px solid var(--line);
        border-radius: 16px;
        overflow: hidden;
        overflow-wrap: anywhere;
      }
      article[data-app="issuance"] {
        --product: light-dark(#13564b, #a4e3d3);
        --product-panel: light-dark(#e6f4ef, #243f3a);
      }
      article[data-app="agents"] {
        --product: light-dark(#2c4f89, #b4cdff);
        --product-panel: light-dark(#e9f0ff, #293854);
      }
      header, section { padding: clamp(14px, 4vw, 22px); }
      header {
        align-items: center;
        background: var(--panel);
        border-bottom: 1px solid var(--line);
        display: flex;
        gap: 11px;
        padding-block: 12px;
      }
      .mark {
        align-items: center;
        background: var(--product-panel);
        border-radius: 10px;
        color: var(--product);
        display: flex;
        flex: 0 0 34px;
        font-size: 13px;
        font-weight: 750;
        height: 34px;
        justify-content: center;
        letter-spacing: -.045em;
      }
      .product { margin: 0; font-weight: 720; }
      .context, .subtitle, .state, .previous { color: var(--muted); }
      .context, .previous { margin: 0; font-size: 12px; }
      .context { display: flex; flex-wrap: wrap; gap: 0 6px; }
      .head {
        align-items: flex-start;
        display: flex;
        flex-wrap: wrap;
        gap: 8px 12px;
        justify-content: space-between;
      }
      h1 {
        margin: 0;
        font-size: clamp(19px, 4.5vw, 24px);
        letter-spacing: -.035em;
        line-height: 1.25;
      }
      .status {
        background: var(--product-panel);
        border-radius: 8px;
        color: var(--product);
        font-size: 12px;
        font-weight: 700;
        padding: 3px 8px;
      }
      .subtitle, .notice, .link-feedback { margin: 8px 0 0; }
      .notice {
        background: var(--panel);
        border-radius: 8px;
        color: var(--muted);
        padding: 10px 12px;
      }
      .facts {
        display: grid;
        grid-template-columns: repeat(auto-fit, minmax(min(155px, 100%), 1fr));
        gap: 8px;
        margin: 14px 0 0;
      }
      .fact { border: 1px solid var(--line); border-radius: 9px; padding: 10px 12px; }
      dt { color: var(--muted); font-size: 12px; }
      dd { font-weight: 680; margin: 3px 0 0; font-variant-numeric: tabular-nums; }
      .previous { display: block; font-weight: 450; margin-top: 2px; }
      .links { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 14px; }
      .links button {
        align-items: center;
        background: var(--panel);
        border: 1px solid var(--line);
        border-radius: 8px;
        color: var(--action);
        cursor: pointer;
        display: inline-flex;
        font: inherit;
        font-size: 13px;
        font-weight: 680;
        gap: 8px;
        max-width: 100%;
        min-height: 44px;
        padding: 7px 12px;
        text-align: left;
      }
      .links button:first-child {
        background: var(--action);
        border-color: transparent;
        color: var(--action-ink);
      }
      .links button:hover { text-decoration: underline; }
      .links button:focus-visible { outline: 2px solid var(--action); outline-offset: 2px; }
      .links button[aria-disabled="true"] { cursor: progress; }
      .actions { margin-top: 14px; }
      .actions label, .actions input, .actions select { display: block; margin: 6px 0; max-width: 100%; }
      .actions input, .actions select { font: inherit; color: inherit; }
      .actions summary { cursor: pointer; font-weight: 650; }
      #draft-body { white-space: pre-wrap; }
      #file-details { font-size: 12px; color: var(--muted); }
      .state { margin: 0; font-size: 13px; }
      .link-feedback { color: var(--muted); font-size: 13px; }
      .link-feedback[data-error="true"] { color: var(--error); }
      .sr-only {
        position: absolute;
        width: 1px;
        height: 1px;
        padding: 0;
        margin: -1px;
        overflow: hidden;
        clip-path: inset(50%);
        white-space: nowrap;
      }
    </style>
  </head>
  <body>
    <main id="widget">
      <article id="card" aria-labelledby="product">
        <header>
          <span class="mark" aria-hidden="true">S</span>
          <div>
            <p class="product" id="product">SignuDoc</p>
            <p class="context">
              <span>Dual Sandbox</span>
              <span id="workspace" hidden></span>
            </p>
          </div>
        </header>
        <section>
          <p class="state" id="state" role="status" hidden></p>
          <noscript>Open SignuDoc from the result in the conversation.</noscript>
          <div id="details" hidden>
            <div class="head">
              <h1 id="title"></h1>
              <span class="status" id="status" hidden></span>
            </div>
            <p class="subtitle" id="subtitle" hidden></p>
            <dl class="facts" id="facts" hidden></dl>
            <p class="notice" id="notice" hidden></p>
            <div class="actions" id="file-panel" hidden>
              <label for="file-input" id="file-label"></label>
              <input id="file-input" type="file" accept="application/pdf,.pdf">
              <p id="file-details" aria-live="polite"></p>
              <label id="type-panel" hidden>Purpose<select id="document-type"></select></label>
              <button type="button" id="file-submit" hidden></button>
            </div>
            <details class="actions" id="draft-panel" hidden>
              <summary>Draft a desk re-review</summary>
              <p><strong id="draft-subject"></strong></p>
              <p id="draft-body"></p>
            </details>
            <div class="links" id="prompts" hidden></div>
            <div class="links" id="links" hidden></div>
            <p class="link-feedback" id="link-feedback" role="status"></p>
          </div>
          <span class="sr-only" id="announcement" role="status"></span>
        </section>
      </article>
    </main>
    <script>
      (() => {
        const version = "2026-01-26";
        const allowedOrigins = new Set(${JSON.stringify(origins)});
        const issuanceOrigin = ${JSON.stringify(issuerSite)};
        const products = new Map([
          ["issuance", "Issuance"],
          ["agreements", "Agreements"],
          ["agents", "Agents"],
        ]);
        const byId = (id) => document.getElementById(id);
        const parent = window.parent;
        const root = document.documentElement;
        const widget = byId("widget");
        const linkFeedback = byId("link-feedback");
        const openLinkError = "This chat host couldn’t open the link. Open SignuDoc directly to continue.";
        const unavailable = "The card couldn’t connect to this chat. Check the SignuDoc result in the conversation.";
        let parentOrigin;
        let initId;
        let initTimer;
        let resultTimer;
        let openRequest;
        let dimensions = {};
        let sizeObserver;
        let lastSize;

        function text(value) {
          return typeof value === "string" ? value.trim() : "";
        }

        function setOptional(id, value) {
          const item = byId(id);
          item.textContent = text(value);
          item.hidden = !item.textContent;
        }

        function showState(message) {
          resetActions();
          finishLink();
          byId("details").hidden = true;
          byId("facts").replaceChildren();
          byId("links").replaceChildren();
          byId("title").textContent = "";
          byId("announcement").textContent = "";
          byId("product").textContent = "SignuDoc";
          delete byId("card").dataset.app;
          for (const id of ["workspace", "status", "subtitle", "notice"]) setOptional(id, "");
          setOptional("state", message);
        }

        function exactSandboxUrl(value) {
          try {
            const url = new URL(text(value));
            if ((url.protocol === "https:" ||
                 (url.protocol === "http:" && ["127.0.0.1", "[::1]", "localhost"].includes(url.hostname))) &&
                allowedOrigins.has(url.origin) && !url.username && !url.password) {
              return url.href;
            }
          } catch {
            // A malformed or relative URL is not an outbound link.
          }
        }

        function renderResult(result) {
          clearTimeout(resultTimer);
          if (result?.isError === true) {
            showState("SignuDoc couldn’t confirm this result. Check the latest information in the conversation.");
            return;
          }
          const card = result?.structuredContent?.card;
          const product = products.get(card?.app);
          if (!product || !text(card.title) || !text(card.workspace)) {
            showState("No card details were returned. Check the SignuDoc result in the conversation.");
            return;
          }

          finishLink();
          resetActions();
          byId("state").hidden = true;
          byId("card").dataset.app = card.app;
          byId("product").textContent = "SignuDoc " + product;
          byId("title").textContent = text(card.title);
          setOptional("workspace", card.workspace);
          setOptional("status", card.status);
          setOptional("subtitle", card.subtitle);
          setOptional("notice", card.notice);
          renderFacts(card.facts, card.kind === "quote-comparison" || card.kind === "quote-review-draft");
          renderLinks(card.links);
          renderActions(card);
          byId("details").hidden = false;
          byId("announcement").textContent = text(card.title) + " loaded.";
        }

        function renderFacts(items, activeComparison) {
          const facts = byId("facts");
          facts.replaceChildren();
          for (const fact of Array.isArray(items) ? items : []) {
            if (!text(fact?.label) || !text(fact?.value)) continue;
            const row = document.createElement("div");
            row.className = "fact";
            const term = document.createElement("dt");
            term.textContent = text(fact.label);
            const description = document.createElement("dd");
            description.textContent = text(fact.value);
            const previousValue = text(fact.previous);
            if (previousValue && previousValue !== description.textContent) {
              const previous = document.createElement("span");
              previous.className = "previous";
              previous.textContent = (activeComparison ? "Saved quote: " : "Previously ") + previousValue;
              description.append(previous);
            }
            row.append(term, description);
            facts.append(row);
          }
          facts.hidden = !facts.childElementCount;
        }

        function renderLinks(items) {
          const links = byId("links");
          links.replaceChildren();
          for (const link of Array.isArray(items) ? items : []) {
            const url = exactSandboxUrl(link?.url);
            const label = text(link?.label);
            if (!url || !label) continue;
            const button = document.createElement("button");
            button.type = "button";
            const labelElement = document.createElement("span");
            labelElement.textContent = label;
            const icon = document.createElement("span");
            icon.textContent = "↗";
            icon.setAttribute("aria-hidden", "true");
            button.append(labelElement, icon);
            button.addEventListener("click", () => openLink(button, url));
            links.append(button);
          }
          links.hidden = !links.childElementCount;
        }

        function send(message, origin = parentOrigin) {
          parent.postMessage({ jsonrpc: "2.0", ...message }, origin);
        }

        function requestId() {
          return Array.from(crypto.getRandomValues(new Uint32Array(4))).join("-");
        }

        function showLinkFeedback(message, isError = false) {
          linkFeedback.dataset.error = String(isError);
          linkFeedback.textContent = message;
        }

        function openLink(button, url) {
          if (openRequest) return;
          const id = requestId();
          const timer = setTimeout(() => finishLink(openLinkError, true), 8000);
          openRequest = { id, timer, button };
          button.setAttribute("aria-disabled", "true");
          showLinkFeedback("Opening link…");
          send({ id, method: "ui/open-link", params: { url } });
        }

        function finishLink(message = "", isError = false) {
          if (openRequest) {
            clearTimeout(openRequest.timer);
            openRequest.button.removeAttribute("aria-disabled");
            openRequest = undefined;
          }
          showLinkFeedback(message, isError);
        }

        function applyHostContext(context) {
          if (context?.theme === "dark" || context?.theme === "light") {
            root.dataset.theme = context.theme;
          }
          if (context?.containerDimensions && typeof context.containerDimensions === "object") {
            dimensions = context.containerDimensions;
            reportSize();
          }
        }

        function reportSize() {
          if (!parentOrigin) return;
          const clampSize = (size, fixed, max) => {
            if (Number.isFinite(fixed) && fixed > 0) return fixed;
            if (Number.isFinite(max) && max > 0) return Math.min(size, max);
            return size;
          };
          const width = clampSize(Math.ceil(window.innerWidth), dimensions.width, dimensions.maxWidth);
          const height = clampSize(Math.ceil(widget.getBoundingClientRect().height), dimensions.height, dimensions.maxHeight);
          if (width === lastSize?.width && height === lastSize?.height) return;
          lastSize = { width, height };
          send({ method: "ui/notifications/size-changed", params: lastSize });
        }

        function initialize(event, message) {
          if (!initId || message.id !== initId || "method" in message ||
              !/^https?:\/\//.test(event.origin)) return;
          clearTimeout(initTimer);
          initId = undefined;
          const result = message.result;
          if (message.error || result?.protocolVersion !== version) {
            showState(unavailable);
            return;
          }

          parentOrigin = event.origin;
          send({ method: "ui/notifications/initialized", params: {} });
          applyHostContext(result.hostContext);
          sizeObserver = new ResizeObserver(reportSize);
          sizeObserver.observe(widget);
          reportSize();
          resultTimer = setTimeout(() => {
            showState("No result has reached this card. Check the SignuDoc result in the conversation.");
          }, 15000);
        }

        function onMessage(event) {
          if (event.source !== parent) return;
          const message = event.data;
          if (!message || message.jsonrpc !== "2.0") return;
          if (!parentOrigin) {
            initialize(event, message);
            return;
          }
          if (event.origin !== parentOrigin) return;

          if (typeof message.id === "number" || typeof message.id === "string") {
            if (message.method === "ping" || message.method === "ui/resource-teardown") {
              send({ id: message.id, result: {} });
              if (message.method === "ui/resource-teardown") {
                window.removeEventListener("message", onMessage);
                sizeObserver.disconnect();
                clearTimeout(resultTimer);
                finishLink();
              }
            } else if (!("method" in message) && settleAction(message)) {
              return;
            } else if (!("method" in message) && openRequest && message.id === openRequest.id) {
              if (message.error || !message.result) finishLink(openLinkError, true);
              else finishLink();
            }
          } else if (!("id" in message)) {
            if (message.method === "ui/notifications/tool-result") renderResult(message.params);
            if (message.method === "ui/notifications/host-context-changed") applyHostContext(message.params);
            if (message.method === "ui/notifications/tool-cancelled") {
              clearTimeout(resultTimer);
              showState("This SignuDoc request was cancelled.");
            }
          }
        }

        ${widgetActions}

        if (parent === window) {
          showState("Open this card from the SignuDoc result in your conversation.");
          return;
        }

        showState("Waiting for SignuDoc…");
        window.addEventListener("message", onMessage);
        initId = requestId();
        initTimer = setTimeout(() => {
          initId = undefined;
          showState(unavailable);
        }, 5000);
        // Only the non-sensitive initialize envelope uses "*". Its matching
        // response must come from the immediate parent and pins its origin.
        send({
          id: initId,
          method: "ui/initialize",
          params: {
            protocolVersion: version,
            appInfo: { name: "SignuDoc Sandbox", version: "1.0.0" },
            appCapabilities: { availableDisplayModes: ["inline"] },
          },
        }, "*");
      })();
    </script>
  </body>
</html>`;
}

export const cardWidgetHtml = renderCardWidget(cardWidgetLinkOrigins, sandboxWidgetIssuanceOrigin);
