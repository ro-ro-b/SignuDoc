import { expect, test } from "@playwright/test";

test("the enterprise callback form sends its origin and keeps the OAuth query out of the referrer", async ({
  page,
}) => {
  const path = "/api/workspace/enterprise/callback";
  const response = await page.goto(
    path + "?code=fixture-code&state=" + "a".repeat(43),
  );
  expect(response?.status()).toBe(200);
  expect(await response?.headerValue("referrer-policy")).toBe("strict-origin");
  expect(await response?.headerValue("content-security-policy")).toContain(
    "default-src 'none'",
  );

  const callbackUrl = new URL(path, page.url());
  const submitted = page.waitForRequest(
    (request) => request.method() === "POST" && request.url() === callbackUrl.href,
  );
  await page.getByRole("button", { name: "Continue to workspace" }).click();
  const headers = await (await submitted).allHeaders();
  expect(headers.origin).toBe(callbackUrl.origin);
  expect(headers.referer).toBe(callbackUrl.origin + "/");
});
