import { expect, test } from "@playwright/test";

test("a recipient can choose a real file check and find help on a narrow screen", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/apps");
  await page.getByRole("link", { name: "Verify my file" }).click();
  const options = page.getByRole("navigation", {
    name: "File verification options",
  });
  await options.getByRole("link", { name: /Issued document or image/ }).click();
  await expect(page.getByLabel("Choose a file")).toBeVisible();
  await expect(
    page.getByRole("heading", { name: "Try an example" }),
  ).toBeVisible();
  await expect(
    page.getByRole("heading", { name: "Bank statements" }),
  ).toBeHidden();
  await page
    .getByText("Invoice and bank statement examples", { exact: true })
    .click();
  await expect(
    page.getByRole("heading", { name: "Bank statements" }),
  ).toBeVisible();

  await page.goto("/verify");
  await page.keyboard.press("Tab");
  await expect(
    page.getByRole("link", { name: "Skip to content" }),
  ).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("main")).toBeFocused();
  await options.getByRole("link", { name: /Signed agreement/ }).click();
  await expect(
    page.getByRole("heading", { name: "Verify a signed agreement" }),
  ).toBeVisible();

  await page.goto("/docs");
  const search = page.getByRole("searchbox");
  await expect(search).toBeInViewport();
  await search.fill("paired");
  await page
    .getByRole("search")
    .getByRole("link", { name: /paired/i })
    .first()
    .click();
  await expect(page).toHaveURL(/\/docs\/read\//);
});
