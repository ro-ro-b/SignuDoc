import assert from "node:assert/strict";
import test from "node:test";

import { getPurposeReview } from "../../app/workspace/(console)/issue/document-purpose.ts";
import { DOCUMENT_TYPES } from "../../lib/demo-statement/policy.ts";
import { signuDocAppAllowsPath } from "../../lib/signudoc-app.ts";
import {
  installedProductLinks,
  issuancePurposeGroups,
  postQuantumSigningCopy,
  productTitle,
  productContent,
  issuedFileCheckHref,
  productContentForNetwork,
  productDestinations,
  productIds,
  sandboxDocumentationLink,
} from "./product-content.ts";
import {
  productWorkspaceNav,
  type ProductAccess,
} from "./workspace-product-nav.ts";

const available: ProductAccess = {
  owner: true,
  mainnet: false,
  statementIssuer: true,
  agentAccess: true,
  privateJobs: true,
  providerConsole: true,
  serviceProviders: true,
  fairfax: true,
};

test("every public app title identifies its product", () => {
  for (const [app, name] of [
    ["issuance", "Issuance"],
    ["agreements", "Agreements"],
    ["agents", "Agents"],
  ] as const) {
    assert.equal(productTitle(app), `SignuDoc ${name}`);
  }
});

function navUrls(
  app: Parameters<typeof productWorkspaceNav>[0],
  access: ProductAccess,
) {
  const { primary, more } = productWorkspaceNav(app, access);
  return [...primary, ...more.flatMap((group) => group.items)].map(
    ({ href }) => href,
  );
}

test("the app picker only opens configured peers, with a local link to the current product", () => {
  const origins = {
    agreements: "https://agreements.example",
    agents: "https://agents.example",
  };
  assert.deepEqual(productDestinations(origins, "issuance"), [
    { app: "issuance", href: "/", current: true },
    { app: "agreements", href: origins.agreements, current: false },
    { app: "agents", href: origins.agents, current: false },
  ]);
  assert.deepEqual(productDestinations({}, null), []);
  assert.deepEqual(productDestinations({ agents: origins.agents }, null), [
    { app: "agents", href: origins.agents, current: false },
  ]);
});

test("the live gateway links to the Issuance product page and preserves workspace paths", () => {
  const origin = "https://issuance.example";
  assert.deepEqual(productDestinations({ issuance: origin }, null, "/", true), [
    { app: "issuance", href: origin + "/document-issuance", current: false },
  ]);
  assert.deepEqual(productDestinations({}, "issuance", "/", true), [
    { app: "issuance", href: "/document-issuance", current: true },
  ]);
  assert.equal(signuDocAppAllowsPath("issuance", "/document-issuance"), true);
  assert.equal(signuDocAppAllowsPath("agreements", "/document-issuance"), false);
});

test("the workspace switcher uses each sibling’s same-site entry and keeps the current workspace local", () => {
  const origins = { issuance: "https://issue.sandbox.example", agreements: "https://agreements.sandbox.example", agents: "https://agents.sandbox.example" };
  for (const current of productIds) {
    assert.deepEqual(productDestinations(origins, current, "/workspace"), productIds.map((app) => ({
      app, current: app === current, href: app === current ? "/workspace" : origins[app] + "/workspace/switch",
    })));
  }
  assert.deepEqual(productDestinations({}, "agents", "/workspace"), [
    { app: "agents", current: true, href: "/workspace" },
  ]);
  assert.deepEqual(productDestinations({}, null, "/workspace"), []);
});

test("the local installation uses its own documentation and Issuance examples", () => {
  const issuance = "http://127.0.0.1:3000";
  assert.deepEqual(installedProductLinks("agents", { issuance }, true), {
    documentation: { href: "/docs", label: "Documentation" },
    issuedFileVerifier: issuance + "/verify/statement/index.html",
  });
  assert.equal(installedProductLinks("issuance", {}, true).issuedFileVerifier, "/verify/statement/index.html");
  assert.equal(installedProductLinks("agents", {}, true).issuedFileVerifier, undefined);
  assert.equal(
    productWorkspaceNav("agents", { ...available, documentationHref: "/docs" }).primary.at(-1)?.href,
    "/docs",
  );
});

test("the product workspaces link to their own tools", () => {
  const issuance = navUrls("issuance", available);
  const agreements = navUrls("agreements", available);
  const agents = navUrls("agents", available);
  assert.ok(issuance.includes("/workspace/issue?new=1"));
  assert.ok(agreements.includes("/workspace/agreements"));
  assert.ok(agreements.includes("/workspace/contracts"));
  assert.ok(agents.includes("/workspace/agent-jobs"));
  assert.ok(agents.includes("/workspace/provider-console"));
  assert.ok(!issuance.includes("/workspace/agreements"));
  assert.ok(!agreements.some((path) => path.startsWith("/workspace/issue")));
  assert.ok(!agreements.includes("/workspace/agent-jobs"));
  assert.ok(!agents.includes("/workspace/agreements"));
});

test("every product's workspace links and local verifiers resolve on its own installation", () => {
  for (const app of productIds) {
    const destinations = ["/apps", ...navUrls(app, available)];
    destinations.push(productContent[app].publicLink.href);
    for (const path of destinations.filter((href) => href.startsWith("/"))) {
      assert.equal(signuDocAppAllowsPath(app, path.split("?", 1)[0]!), true, `${app}: ${path}`);
    }
  }
  assert.equal(productContent.agents.publicLink.href, "/agent-jobs/request");
});

test("all Sandbox workspaces link directly to the public documentation from the top navigation", () => {
  for (const app of productIds) {
    for (const owner of [true, false]) {
      const access = { ...available, owner };
      const { primary } = productWorkspaceNav(app, access);
      assert.deepEqual(
        primary.filter(({ label }) => label === "Documentation"),
        [sandboxDocumentationLink],
      );
      assert.ok(
        !navUrls(app, { ...access, mainnet: true }).includes(
          sandboxDocumentationLink.href,
        ),
      );
    }
  }
});

test("Sandbox Issuance puts verification in the top navigation and proof under More", () => {
  const member = { ...available, owner: false, statementIssuer: false };
  const proof = "/workspace/proof-and-recovery";
  for (const access of [available, member]) {
    const { primary, more } = productWorkspaceNav("issuance", access);
    assert.ok(primary.includes(productContent.issuance.publicLink));
    assert.ok(!primary.some(({ href }) => href === proof));
    assert.ok(more.some(({ items }) => items.some(({ href }) => href === proof)));
  }
});

test("Agreements links to the signed-agreement verifier from the top navigation", () => {
  for (const owner of [true, false]) {
    const { primary } = productWorkspaceNav("agreements", { ...available, owner });
    assert.deepEqual(primary.find(({ label }) => label === "Verify"), {
      href: productContent.agreements.publicLink.href,
      label: "Verify",
    });
  }
});

test("Mainnet Issuance explains issuing an original and retains the agreement verifier", () => {
  const mainnet = productContentForNetwork("issuance", true);
  assert.equal(mainnet.publicLink.href, "/verify/tenant");
  assert.equal(signuDocAppAllowsPath("issuance", mainnet.publicLink.href), true);
  assert.equal(mainnet.sandboxLink?.href, "https://signudoc-issuance-sandbox.vercel.app/verify/statement/index.html");
  assert.match(mainnet.description, /Issue and verify original PDFs, JPEGs and PNGs on Mainnet/);
  assert.ok(mainnet.steps.some(({ name }) => name === "Review the fee and issue"));
  assert.equal(productContentForNetwork("issuance", false), productContent.issuance);
  assert.equal(productContentForNetwork("agreements", true), productContent.agreements);
  assert.equal(productContentForNetwork("agents", true), productContent.agents);
});

test("public Issuance use cases cover the guided purposes available to issuers", () => {
  const publicPurposes = issuancePurposeGroups.flatMap(({ purposes }) => [...purposes]).sort();
  assert.deepEqual(publicPurposes, DOCUMENT_TYPES.filter(getPurposeReview).sort());
});

test("post-quantum signing copy follows the product, network and signing policy", () => {
  for (const mainnet of [false, true]) {
    assert.match(
      postQuantumSigningCopy("agreements", mainnet, true) ?? "",
      /ML-DSA-65.*seals a new agreement PDF/,
    );
    assert.equal(
      postQuantumSigningCopy("agreements", mainnet, false),
      undefined,
    );
    assert.equal(postQuantumSigningCopy("agents", mainnet, true), undefined);
  }
  assert.match(
    postQuantumSigningCopy("issuance", false, false) ?? "",
    /receipts include a post-quantum ML-DSA-65 signature alongside ECDSA P-256/,
  );
  assert.match(postQuantumSigningCopy("issuance", true, true) ?? "", /Mainnet issuance receipts include a post-quantum ML-DSA-65 signature/);
});

test("navigation respects issuer, membership, installation and network availability", () => {
  const member = { ...available, owner: false, statementIssuer: false };
  const disabled = {
    ...available,
    statementIssuer: false,
    privateJobs: false,
    agentAccess: false,
  };
  assert.ok(!navUrls("issuance", member).includes("/workspace/issue?new=1"));
  assert.ok(!navUrls("issuance", disabled).includes("/workspace/issue?new=1"));
  const mainnetIssuance = navUrls("issuance", { ...available, mainnet: true });
  assert.ok(mainnetIssuance.includes("/workspace/issue?new=1"));
  assert.ok(!navUrls("issuance", { ...disabled, mainnet: true }).includes("/workspace/issue?new=1"));
  assert.ok(mainnetIssuance.includes("/workspace/proof-and-recovery"));
  assert.ok(!navUrls("agents", member).includes("/workspace/agent-jobs"));
  assert.ok(!navUrls("agents", member).includes("/workspace/agent-access"));
  for (const href of ["/workspace/agent-outcomes", "/workspace/agent-reviews"]) {
    assert.ok(
      productWorkspaceNav("agents", available).primary.some(
        (item) => item.href === href,
      ),
    );
    for (const denied of [member, disabled, { ...available, mainnet: true }]) {
      assert.ok(!navUrls("agents", denied).includes(href));
    }
  }
  assert.ok(!navUrls("agents", disabled).includes("/workspace/agent-jobs"));
  assert.ok(!navUrls("agents", disabled).includes("/workspace/agent-access"));
});

test("funding is reachable from every owner workspace on either network", () => {
  for (const app of productIds) {
    for (const mainnet of [false, true]) {
      const path = "/workspace/funding";
      const access = { ...available, mainnet };
      assert.equal(
        signuDocAppAllowsPath(app, path, mainnet ? "mainnet" : "sandbox"),
        true,
      );
      assert.ok(navUrls(app, access).includes(path));
      assert.ok(!navUrls(app, { ...access, owner: false }).includes(path));
    }
  }
});

test("file choices use the owning issuer registry across standalone and combined profiles", () => {
  const issuer = "https://issuance.example";
  const path = "/verify/statement/index.html";
  for (const app of [null, "agreements", "agents"] as const) {
    assert.equal(issuedFileCheckHref(app, true, { issuance: issuer }), issuer + path + "?network=mainnet");
    assert.equal(issuedFileCheckHref(app, true, {}), "https://signudoc-issuance-mainnet.vercel.app" + path + "?network=mainnet");
    assert.equal(issuedFileCheckHref(app, false, { issuance: issuer }), issuer + path);
  }
  assert.equal(issuedFileCheckHref("issuance", true, { issuance: issuer }), path + "?network=mainnet");
  assert.equal(issuedFileCheckHref(null, false, {}), path);
  assert.equal(issuedFileCheckHref("agents", false, {}), undefined);
});
