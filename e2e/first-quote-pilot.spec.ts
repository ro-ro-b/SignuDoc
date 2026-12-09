import { expect, test } from "@playwright/test";

test("the worksheet cannot be edited before the browser reads its saved observations", async ({
  request,
}) => {
  const response = await request.get("/quote/pilot");
  expect(response.status()).toBe(200);
  const html = await response.text();
  const main = html.match(/<main\b[\s\S]*?<\/main>/)?.[0] ?? "";
  expect(main).toContain("Loading saved observations…");
  expect(main).not.toMatch(/<(fieldset|select|input)\b/);
  expect(main).not.toContain("Decision pending");
});
