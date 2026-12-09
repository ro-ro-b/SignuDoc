import assert from "node:assert/strict";
import test from "node:test";
import { describeSigningProvider } from "../../lib/services/signing-providers.ts";
import { providerConfirmation } from "./provider-confirmation.ts";

const workspace = {
  level: "advanced",
  workspaceCertificate: true,
  startUrl: "/start",
} as const;

test("the Smart-ID test guest sees the selected provider, fictional identity and automatic approval", () => {
  const provider = describeSigningProvider("sk-smart-id-demo", {});
  assert.ok(provider);
  const copy = providerConfirmation({ ...workspace, ...provider });
  assert.match(
    copy.requirement,
    /fictional guest OK TEST through SK Smart-ID Demo/,
  );
  assert.match(copy.next, /approves the signature automatically/);
  assert.doesNotMatch(
    Object.values(copy).join(" "),
    /eID Easy|intended to be binding/,
  );
});

test("ordinary certificate confirmations use the selected provider and signature level", () => {
  for (const [id, name] of [
    ["eideasy", "eID Easy"],
    ["csc", "Example Trust"],
  ] as const) {
    const provider = describeSigningProvider(id, {
      CSC_PROVIDER_NAME: "Example Trust",
    });
    assert.ok(provider);
    const copy = providerConfirmation({ ...workspace, ...provider });
    assert.ok(
      copy.requirement.includes(
        `a signature through ${name}, made with a certificate in your own name`,
      ),
    );
    assert.ok(copy.next.includes(`${name} asks you to confirm who you are`));
    for (const level of ["advanced", "qualified"] as const) {
      const ordinary = providerConfirmation({
        ...workspace,
        workspaceCertificate: false,
        ...provider,
        level,
      });
      assert.ok(ordinary.requirement.includes(`${level} electronic signature`));
      assert.ok(ordinary.next.includes(name));
    }
  }
  assert.equal(describeSigningProvider("unrecognised", {}), null);
});
