import assert from "node:assert/strict";
import { test } from "node:test";
import type { SignuDocApp } from "./signudoc-app.ts";
import {
  signuDocEnterprisePath,
  signuDocRecordReturn,
} from "./signudoc-record-return.ts";

const apps = ["issuance", "agreements", "agents"] as const;

test("workspace sign-in resumes the selected tool in its own Sandbox app", () => {
  const paths: [string, readonly SignuDocApp[]][] = [
    ["/workspace/issue", ["issuance"]],
    ["/workspace/issue?new=1", ["issuance"]],
    ["/workspace/issue?resume=1", ["issuance"]],
    ["/workspace/proof-and-recovery", ["issuance", "agreements"]],
    ["/workspace/costs", ["agreements"]],
    ["/workspace/agent-access", apps],
    ["/workspace/document-use", ["agents"]],
  ];

  for (const [path, allowed] of paths) {
    for (const app of apps) {
      assert.equal(
        signuDocRecordReturn(path, app, "sandbox"),
        allowed.includes(app) ? path : undefined,
        `${app} ${path}`,
      );
    }
    assert.equal(signuDocRecordReturn(path, null, "sandbox"), undefined);
  }

  assert.equal(
    signuDocEnterprisePath(
      signuDocRecordReturn("/workspace/issue?new=1", "issuance", "sandbox"),
    ),
    "/workspace/enterprise?resume=%2Fworkspace%2Fissue%3Fnew%3D1",
  );
  assert.equal(
    signuDocEnterprisePath(
      signuDocRecordReturn("/workspace/issue?new=1", "agreements", "sandbox"),
    ),
    "/workspace/enterprise",
  );
});

test("workspace returns respect Mainnet route limits", () => {
  for (const [value, app] of [
    ["/workspace/issue", "agents"],
    ["/workspace/document-use", "agents"],
    ["/workspace/agent-reviews", "agents"],
    ["/workspace/receiving-desk", "agents"],
  ] as const) {
    assert.equal(signuDocRecordReturn(value, app, " Mainnet "), undefined);
  }
  for (const [value, app] of [
    ["/workspace/issue", "issuance"],
    ["/workspace/issue?new=1", "issuance"],
    ["/workspace/issue?resume=1", "issuance"],
    ["/workspace/proof-and-recovery", "issuance"],
    ["/workspace/costs", "agreements"],
    ["/workspace/agent-access", "agents"],
  ] as const) {
    assert.equal(signuDocRecordReturn(value, app, "mainnet"), value);
  }
});

test("workspace sign-in still resumes known records and progress views", () => {
  const id = "17fd58f0-5b9d-46d1-bfb5-a83a374a1261";
  for (const value of [
    "/workspace/agent-reviews",
    "/workspace/agent-reviews/freight",
    "/workspace/agent-jobs?intent=research",
    `/workspace/agent-jobs?intent=research&followUp=${id}.2`,
    "/workspace/agent-jobs?intent=create",
    "/workspace/agent-jobs?intent=compare",
    "/workspace/agent-jobs?intent=custom",
    `/agent-jobs/${id}?progress=map#item-progress`,
  ]) {
    assert.equal(signuDocRecordReturn(value, "agents", "sandbox"), value);
  }
  const agreement = `/workspace/agreements/${id}`;
  assert.equal(signuDocRecordReturn(agreement, "agreements", "sandbox"), agreement);
  assert.equal(signuDocRecordReturn(agreement, "agents", "sandbox"), undefined);
  assert.equal(signuDocRecordReturn(agreement, "agreements", "mainnet"), agreement);
  assert.equal(signuDocRecordReturn(agreement, null, "sandbox"), agreement);
});

test("workspace returns reject unsupported query values and non-workspace destinations", () => {
  const id = "17fd58f0-5b9d-46d1-bfb5-a83a374a1261";
  for (const value of [
    "/workspace/issue?token=secret",
    "/workspace/issue?new=1&resume=1",
    "/workspace/issue?new=1&new=1",
    "/workspace/issue?new=2",
    "/workspace/issue?new=1#extra",
    "/workspace/issue/",
    "/workspace/issue/../agent-access",
    "/workspace/issue?new=1\n",
    "/workspace/document-use?file=token",
    "/workspace/costs?return=https://elsewhere.invalid",
    "/workspace/agent-reviews?return=https://elsewhere.invalid",
    "/workspace/agent-jobs?intent=audit",
    `/workspace/agent-jobs?intent=research&followUp=${id}.2&extra=1`,
    "/workspace/agent-jobs?intent=custom&intent=research",
    "/workspace/agent-jobs?intent=compare&return=https://elsewhere.invalid",
    "/workspace/agent-jobs?intent=create\n",
    "https://host/workspace/issue",
    `//host/workspace/jobs/${id}`,
    `/sign/${id}`,
    `/workspace/jobs/${id}?token=x`,
    `/api/workspace/jobs/${id}`,
    `/workspace/jobs/${id}\n`,
    ["/workspace"],
  ]) {
    for (const app of apps) {
      assert.equal(signuDocRecordReturn(value, app, "sandbox"), undefined);
    }
  }
});
