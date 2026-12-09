import { ISSUANCE_MAX_FILE_BYTES } from "../../../../public/verify/statement/file-limits.mjs";

// Runs inside the MCP Apps iframe. Selected bytes stay in memory until the card
// changes. Only direct user actions can dispatch a tool or post a follow-up.
export const widgetActions = String.raw`
        let activeCard;
        let selection;
        let issuing;
        let generation = 0;
        const actionsPending = new Map();

        function rpc(method, params, timeout = 15000) {
          const id = requestId();
          return new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
              actionsPending.delete(id);
              reject(new Error("The chat did not confirm the result."));
            }, timeout);
            actionsPending.set(id, { resolve, reject, timer });
            send({ id, method, params });
          });
        }
        function settleAction(message) {
          const pending = actionsPending.get(message.id);
          if (!pending) return false;
          clearTimeout(pending.timer);
          actionsPending.delete(message.id);
          if (message.error || !message.result || message.result.isError) {
            const error = new Error(text(message.result?.structuredContent?.message) ||
              text(message.error?.message) || "The chat did not complete this action.");
            error.code = message.result?.structuredContent?.code;
            pending.reject(error);
          } else pending.resolve(message.result);
          return true;
        }
        function resetActions() {
          generation++;
          activeCard = undefined;
          selection = undefined;
          issuing = undefined;
          byId("file-input").value = "";
          byId("file-panel").hidden = true;
          byId("draft-panel").hidden = true;
          byId("draft-panel").open = false;
          byId("prompts").replaceChildren();
          byId("prompts").hidden = true;
          byId("file-details").textContent = "";
          byId("file-submit").hidden = true;
          byId("type-panel").hidden = true;
        }
        function renderActions(card) {
          activeCard = card;
          if (text(card.draft?.body) && text(card.draft?.subject)) {
            byId("draft-panel").hidden = false;
            byId("draft-panel").open = card.kind === "quote-review-draft";
            byId("draft-subject").textContent = text(card.draft.subject);
            byId("draft-body").textContent = text(card.draft.body);
          }
          const issue = card.app === "issuance" && card.issuance;
          const compare = card.app === "agents" && text(card.compareReference);
          if (issue || compare) {
            byId("file-panel").hidden = false;
            byId("file-input").disabled = false;
            byId("file-input").accept = issue ? ".pdf,.png,.jpg,.jpeg,application/pdf,image/png,image/jpeg" : ".pdf,application/pdf";
            byId("file-label").textContent = issue ? "Original PDF, PNG or JPEG" : "Compare a quote PDF";
            byId("file-submit").textContent = issue ? "Confirm and issue file" : "Compare with saved quote";
            if (issue) {
              const types = byId("document-type");
              types.replaceChildren();
              for (const value of issue.types) {
                const option = document.createElement("option");
                option.value = value;
                option.textContent = value.replaceAll("-", " ");
                types.append(option);
              }
              types.value = issue.documentType;
              types.disabled = false;
              byId("type-panel").hidden = false;
            }
          }
          for (const prompt of Array.isArray(card.prompts) ? card.prompts : []) {
            if (!text(prompt.label) || !text(prompt.text)) continue;
            const button = document.createElement("button");
            button.type = "button";
            button.textContent = prompt.label;
            button.addEventListener("click", async () => {
              if (button.disabled) return;
              const current = generation;
              button.disabled = true;
              try {
                await rpc("ui/message", { role: "user", content: [{ type: "text", text: prompt.text }] });
                if (current === generation) showLinkFeedback("Sent to the conversation.");
              } catch {
                if (current === generation) showLinkFeedback("Ask in the conversation: " + prompt.text);
              } finally { button.disabled = false; }
            });
            byId("prompts").append(button);
            byId("prompts").hidden = false;
          }
        }
        function encodePdf(bytes) {
          let data = "";
          for (let i = 0; i < bytes.length; i += 16384) {
            data += String.fromCharCode(...bytes.subarray(i, i + 16384));
          }
          return btoa(data);
        }
        byId("file-input").addEventListener("change", async () => {
          const file = byId("file-input").files?.[0];
          const current = ++generation;
          selection = undefined;
          byId("file-submit").hidden = true;
          byId("file-details").textContent = "";
          showLinkFeedback("");
          if (!file || !activeCard) return;
          const maxMiB = activeCard.issuance ? ${ISSUANCE_MAX_FILE_BYTES / (1024 * 1024)} : 1;
          try {
            if (!file.name || file.name.length > 255) throw new Error("Choose a file with a shorter filename.");
            if (!file.size || file.size > maxMiB * 1024 * 1024) throw new Error("Choose a file up to " + maxMiB + " MiB.");
            const bytes = new Uint8Array(await file.arrayBuffer());
            const pdf = String.fromCharCode(...bytes.slice(0, 5)) === "%PDF-";
            if (!pdf) {
              if (!activeCard.issuance) throw new Error("Choose a PDF file.");
              const png = [137,80,78,71,13,10,26,10].every((byte, i) => bytes[i] === byte);
              const jpeg = bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255;
              if (!png && !jpeg) throw new Error("Choose a PDF, PNG or JPEG file.");
              const preview = await createImageBitmap(file);
              preview.close();
            }
            const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
            if (current !== generation) return;
            const hash = Array.from(digest, b => b.toString(16).padStart(2, "0")).join("");
            const keepOriginal = !pdf || file.size > 2 * 1024 * 1024;
            selection = { filename: file.name, hash, keepOriginal, contentBase64: keepOriginal ? undefined : encodePdf(bytes) };
            byId("file-details").textContent = file.name + " · " + file.size.toLocaleString() + " bytes · SHA-256 " + hash;
            byId("file-submit").hidden = false;
            byId("file-submit").disabled = false;
          } catch (error) {
            if (current === generation) showLinkFeedback(error.message || "This file could not be opened.", true);
          }
        });
        byId("file-submit").addEventListener("click", async () => {
          const button = byId("file-submit");
          if (button.disabled || !activeCard || !selection) return;
          const current = generation;
          const card = activeCard;
          const isIssue = card.app === "issuance" && card.issuance;
          button.disabled = true;
          byId("file-input").disabled = true;
          byId("document-type").disabled = true;
          try {
            if (!isIssue) {
              showLinkFeedback("Comparing your file with the saved quote…");
              const result = await rpc("tools/call", { name: "compare_attached_quote", arguments: {
                reference: card.compareReference, pdf: { filename: selection.filename, contentBase64: selection.contentBase64 },
              } }, 60000);
              if (current === generation) {
                renderResult(result);
                const compared = result.structuredContent?.card;
                if (compared?.kind === "quote-comparison") {
                  const comparison = [text(compared.title), text(compared.notice),
                    ...(compared.facts || []).map(fact => text(fact.label) + ": " + text(fact.value))].join("\n");
                  rpc("ui/update-model-context", { content: [{ type: "text", text: comparison }] }).catch(() => {});
                }
              }
              return;
            }
            const retry = Boolean(issuing);
            if (!issuing) issuing = crypto.randomUUID();
            const args = { requestId: issuing, expectedWorkspaceId: card.issuance.workspaceId };
            const type = byId("document-type").value;
            const keepOriginal = selection.keepOriginal || type === "student-transcript";
            const tool = retry ? "resume_document_issuance" : keepOriginal ? "issue_document_proof" : "issue_document";
            if (!retry) {
              if (keepOriginal) args.fileSha256 = selection.hash;
              else args.pdfBase64 = selection.contentBase64;
              args.documentType = type;
            }
            showLinkFeedback(retry ? "Checking the original request…" : "Issuing this file on Dual Sandbox…");
            const result = await rpc("tools/call", { name: tool, arguments: args }, 65000);
            if (current !== generation) return;
            const data = result.structuredContent;
            if (typeof data?.requestId === "string" && /^[a-f0-9-]{36}$/i.test(data.requestId)) issuing = data.requestId;
            if (data?.status !== "issued" || !/^SDOC-[A-F0-9]{20}$/.test(data?.reference)) {
              showLinkFeedback("Issuance is pending. Check this request again.");
              return;
            }
            const ref = data.reference;
            const held = data.issuerHeld === true;
            const links = [{ label: "Recipient verification link", url: issuanceOrigin + "/verify/statement/index.html?reference=" + ref }];
            if (!held) links.unshift({ label: "Download issued PDF", url: issuanceOrigin + "/api/workspace/documents/" + ref });
            renderResult({ structuredContent: { card: {
              app: "issuance", workspace: card.workspace, title: "File issued", status: "Issued",
              subtitle: ref, facts: [{ label: "Purpose", value: data.documentType?.replaceAll("-", " ") }, ...card.facts],
              notice: held ? "Share your original file and its verification link with the recipient." : "Download the issued PDF and share it with its verification link.",
              links,
            } } });
          } catch (error) {
            if (current === generation) {
              const denied = ["invalid_request", "forbidden", "insufficient_scope", "sign_in_required", "not_found"].includes(error.code);
              if (denied) {
                issuing = undefined;
                button.textContent = isIssue ? "Confirm and issue file" : "Compare with saved quote";
              }
              showLinkFeedback(error.message || "The result could not be confirmed.", true);
            }
          } finally {
            if (current === generation) {
              button.disabled = false;
              if (issuing) {
                button.textContent = "Check issuance request";
              } else {
                byId("file-input").disabled = false;
                byId("document-type").disabled = false;
              }
            }
          }
        });
`;
