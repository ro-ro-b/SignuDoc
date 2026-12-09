// Anonymous acceptance check for the exact mint of the fictional issuer receipt.
// Pass the expected template, issuer owner and publisher account independently
// of the object response. The command only reads Dual Sandbox and the samples.
import { readFile } from "node:fs/promises";

import { createStatementVerifier } from "../../public/verify/statement/engine.mjs";
import { issuerKey, receipt } from "../../public/verify/statement/evidence.mjs";

const [objectId, actionId, templateId, owner, actor, ...extra] =
  process.argv.slice(2);
const id = /^[a-f0-9]{24}$/;
const address = /^0x[a-fA-F0-9]{40}$/;
if (
  extra.length ||
  ![objectId, actionId, templateId].every((value) => id.test(value)) ||
  ![owner, actor].every((value) => address.test(value))
) {
  throw new Error(
    "Usage: node scripts/statement/check-readback.mjs <object> <action> <template> <owner> <actor>",
  );
}

const actionUrl = new URL(
  "https://api-sandbox.dual.network/public/action-logs",
);
actionUrl.searchParams.set("id", actionId);
actionUrl.searchParams.set("limit", "1");
actionUrl.searchParams.set("_cb", crypto.randomUUID());
const response = await fetch(actionUrl, {
  cache: "no-store",
  credentials: "omit",
  redirect: "error",
  signal: AbortSignal.timeout(8000),
});
if (!response.ok)
  throw new Error(`Anonymous action lookup returned HTTP ${response.status}`);
const { action_logs } = await response.json();
const anchor = {
  objectId,
  actionId,
  templateId,
  owner,
  actor,
  issuedAt: action_logs?.[0]?.when_created,
};

const verify = createStatementVerifier({
  key: issuerKey,
  proof: receipt,
  anchor,
});
const sample = (name) =>
  readFile(
    new URL(
      `../../public/verify/statement/samples/${name}.pdf`,
      import.meta.url,
    ),
  );
const [original, changed] = await Promise.all([
  sample("original"),
  sample("changed"),
]);
const [verified, altered] = await Promise.all([
  verify(new File([original], "original.pdf")),
  verify(new File([changed], "changed.pdf")),
]);
if (verified.status !== "verified" || altered.status !== "changed") {
  throw new Error(
    `Sandbox readback failed (original: ${verified.status}, altered: ${altered.status})`,
  );
}
process.stdout.write(
  JSON.stringify(
    {
      anchor,
      record: verified.record,
      original: verified.status,
      altered: altered.status,
    },
    null,
    2,
  ) + "\n",
);
