import { readFile } from "node:fs/promises";

import {
  expect,
  test,
  type Browser,
  type BrowserContext,
  type Page,
  type TestInfo,
} from "@playwright/test";
import {
  PDFArray,
  PDFDict,
  PDFDocument,
  PDFHexString,
  PDFName,
  PDFRef,
  rgb,
  StandardFonts,
} from "pdf-lib";

import { e2eSetupToken } from "../playwright.config";
import { extractLink, waitForEmail } from "./support/outbox";

// The sender's own tools, end to end in the production build:
//
// - several PDFs combined into one envelope, in the browser, signed by a
//   guest and sealed once, with the packet on the timeline and certificate;
// - the public Combine PDFs tool, which uploads nothing;
// - the envelope status report and its CSV;
// - the address book, used deliberately in the signer and template steps.
//
// It runs after signing-flow.spec.ts, on the install that test set up, and
// sets one up itself when run alone.

const PASSWORD = "correct horse battery staple 42";
// Starts like a spreadsheet formula on purpose: the CSV must not run it.
const PACKET_TITLE = "=SUM(1+1) Services packet";

type Fixture = { buffer: Buffer; mimeType: string; name: string };

// Pages are told apart by their width: page n of a fixture made from base
// b is b + n points wide.
async function makePdf(
  name: string,
  label: string,
  base: number,
  pageCount: number,
): Promise<Fixture> {
  const document = await PDFDocument.create();
  const font = await document.embedFont(StandardFonts.HelveticaBold);

  for (let pageNumber = 1; pageNumber <= pageCount; pageNumber += 1) {
    const page = document.addPage([base + pageNumber, 792]);

    // Enough on the page to recognise it in a thumbnail.
    page.drawRectangle({
      color: rgb(0.33, 0.25, 0.84),
      height: 150,
      width: base + pageNumber,
      x: 0,
      y: 642,
    });
    page.drawText(label, {
      color: rgb(1, 1, 1),
      font,
      size: 44,
      x: 48,
      y: 700,
    });

    for (let line = 0; line < 12; line += 1) {
      page.drawRectangle({
        color: rgb(0.86, 0.87, 0.91),
        height: 10,
        width: (base - 160) * (0.55 + ((line * 7 + pageNumber) % 5) / 10),
        x: 48,
        y: 580 - line * 34,
      });
    }

    page.drawText(`Page ${String(pageNumber)}`, {
      font,
      size: 20,
      x: 48,
      y: 120,
    });
  }

  return {
    buffer: Buffer.from(await document.save()),
    mimeType: "application/pdf",
    name,
  };
}

function widths(document: PDFDocument): number[] {
  return document.getPages().map((page) => Math.round(page.getWidth()));
}

function bookmarks(document: PDFDocument): { page: number; title: string }[] {
  const outlines = document.catalog.lookupMaybe(
    PDFName.of("Outlines"),
    PDFDict,
  );
  const pageRefs = document.getPages().map((page) => page.ref.toString());
  const entries: { page: number; title: string }[] = [];
  let item = outlines?.lookupMaybe(PDFName.of("First"), PDFDict);

  while (item) {
    const target = item.lookup(PDFName.of("Dest"), PDFArray).get(0);

    entries.push({
      page:
        target instanceof PDFRef ? pageRefs.indexOf(target.toString()) + 1 : 0,
      title: item.lookup(PDFName.of("Title"), PDFHexString).decodeText(),
    });
    item = item.lookupMaybe(PDFName.of("Next"), PDFDict);
  }

  return entries;
}

async function pdfText(bytes: Uint8Array): Promise<string> {
  const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
  const document = await pdfjs.getDocument({
    data: new Uint8Array(bytes),
    useSystemFonts: false,
    verbosity: 0,
  }).promise;
  const parts: string[] = [];

  for (let pageNumber = 1; pageNumber <= document.numPages; pageNumber += 1) {
    const content = await (await document.getPage(pageNumber)).getTextContent();

    parts.push(
      content.items.map((item: { str?: string }) => item.str ?? "").join(" "),
    );
  }

  await document.destroy();

  return parts.join("\n").replace(/\s+/g, " ");
}

function watchPage(page: Page, problems: string[]) {
  page.on("pageerror", (error) => problems.push(`pageerror: ${error.message}`));
  page.on("console", (message) => {
    const text = message.text();

    if (/content security policy|hydrat/i.test(text)) {
      problems.push(text.slice(0, 300));
    }
  });
}

async function snap(page: Page, testInfo: TestInfo, name: string) {
  // The caret is left alone: hiding it changes the page's styles, which a
  // page still hydrating would report as a mismatch.
  await page.screenshot({
    caret: "initial",
    fullPage: true,
    path: testInfo.outputPath(`${name}.png`),
  });
}

async function signInAsNewSender(
  browser: Browser,
  email: string,
): Promise<{ context: BrowserContext; page: Page }> {
  const context = await browser.newContext({
    viewport: { height: 900, width: 1440 },
  });
  const page = await context.newPage();

  await page.goto("/");

  if (new URL(page.url()).pathname === "/setup") {
    // Run on its own: this test sets the site up, as its administrator.
    await page.getByLabel("Organization name").fill("Workspace Tools Ltd");
    await page.getByLabel("Your name").fill("Sam Sender");
    await page.getByLabel("Your email").fill(email);
    await page.getByLabel("Password").fill(PASSWORD);
    await page.getByLabel("Support email").fill(`help+${email}`);
    await page.getByLabel("Setup token").fill(e2eSetupToken);
    await page.getByRole("button", { name: "Finish setup" }).click();
    await expect(page).toHaveURL(/\/settings/);

    return { context, page };
  }

  await page.goto("/signup");
  await page.getByLabel("Full name").fill("Sam Sender");
  await page.getByLabel("Email").fill(email);
  await page.getByLabel("Password").fill(PASSWORD);
  await page.getByRole("button", { name: "Sign up" }).click();
  await expect(
    page.getByText("Check your email to verify your sender account."),
  ).toBeVisible();

  const verification = await waitForEmail({
    template: "email_verification",
    to: email,
  });

  await page.goto(extractLink(verification.text, "/api/auth/verify-email"));
  await expect(page).toHaveURL(/\/login/);
  await page.getByLabel("Email").fill(email);
  await page.getByLabel("Password").fill(PASSWORD);
  await page.getByRole("button", { name: "Log in" }).click();
  await expect(page).toHaveURL(/\/dashboard$/);

  return { context, page };
}

test("a sender combines PDFs, tracks them in the report and keeps an address book", async ({
  browser,
}, testInfo) => {
  test.setTimeout(240_000);

  const runId = String(Date.now());
  const senderEmail = `tools+${runId}@example.com`;
  const signerEmail = `client+${runId}@example.com`;
  const copyEmail = `copy+${runId}@example.com`;
  const problems: string[] = [];
  const agreement = await makePdf(
    "services-agreement.pdf",
    "Agreement",
    600,
    2,
  );
  const appendix = await makePdf("appendix-a_rates.pdf", "Appendix", 700, 3);
  const extra = await makePdf("schedule-b.pdf", "Schedule B", 800, 1);
  let envelopeId = "";

  await test.step("the Combine PDFs tool works for anyone, and uploads nothing", async () => {
    const visitor = await browser.newContext({
      acceptDownloads: true,
      viewport: { height: 900, width: 1440 },
    });
    const page = await visitor.newPage();
    const apiCalls: string[] = [];

    watchPage(page, problems);
    await page.goto("/tools/prepare-pdf");
    await expect(
      page.getByRole("heading", { level: 1, name: "Combine PDFs" }),
    ).toBeVisible();
    page.on("request", (request) => {
      const { pathname } = new URL(request.url());

      if (pathname.startsWith("/api/")) {
        apiCalls.push(`${request.method()} ${pathname}`);
      }
    });

    await page.getByLabel("Upload PDF").setInputFiles([agreement, appendix]);
    // A second pick adds to the list; the same file again is not added twice.
    await page.getByLabel("Upload PDF").setInputFiles([extra, agreement]);
    await expect(
      page.getByText("“services-agreement.pdf” is already in the list."),
    ).toBeVisible();
    await expect(page.locator("[data-packet-document] img")).toHaveCount(3);

    await page.getByRole("button", { name: "Move Schedule b up" }).click();
    await expect(
      page.getByRole("button", { name: "Move Schedule b up" }),
    ).toBeFocused();
    await page.getByLabel("Name for document 1").fill("Agreement");
    await page.getByLabel("Name for document 2").fill("Schedule B");
    await page.getByLabel("Name for document 3").fill("Appendix A — rates");
    await page
      .getByRole("button", { name: "Choose pages of Appendix A — rates" })
      .click();
    await page.getByLabel("Pages to include").fill("3, 1");
    await expect(
      page.getByText("2 pages of 3, in the order written."),
    ).toBeVisible();
    await page.getByLabel("File name").fill("Signed bundle");
    await snap(page, testInfo, "tool-desktop");

    const downloadPromise = page.waitForEvent("download");

    await page.getByRole("button", { name: "Combine and download" }).click();

    const download = await downloadPromise;

    expect(download.suggestedFilename()).toBe("Signed bundle.pdf");

    const combined = await PDFDocument.load(
      await readFile((await download.path())!),
      { updateMetadata: false },
    );

    // Exactly the pages chosen, in the order chosen.
    expect(widths(combined)).toEqual([601, 602, 801, 703, 701]);
    expect(bookmarks(combined)).toEqual([
      { page: 1, title: "Agreement" },
      { page: 3, title: "Schedule B" },
      { page: 4, title: "Appendix A — rates" },
    ]);
    await expect(page.getByText("Your combined PDF is ready")).toBeVisible();
    expect(apiCalls).toEqual([]);

    await page.setViewportSize({ height: 844, width: 390 });
    await snap(page, testInfo, "tool-mobile");
    await visitor.close();
  });

  const { context, page } = await signInAsNewSender(browser, senderEmail);

  watchPage(page, problems);

  await test.step("two PDFs become one envelope, combined in the browser", async () => {
    await page.goto("/envelopes/new");
    await page.getByLabel("Envelope title").fill(PACKET_TITLE);
    await page.getByLabel("Upload PDF").setInputFiles([agreement, appendix]);
    await expect(page.locator("[data-packet-document] img")).toHaveCount(2);
    await expect(
      page.getByText("One combined PDF, signed and sealed as one"),
    ).toBeVisible();
    await expect(page.getByText(/Every signer sees every page/)).toBeVisible();

    // A page that is not there stops it going on.
    await page
      .getByRole("button", { name: "Choose pages of Appendix a rates" })
      .click();
    await page.getByLabel("Pages to include").fill("1-4");
    await expect(
      page.getByText("Page 4 is not in this PDF, which has 3 pages."),
    ).toBeVisible();
    await expect(page.getByRole("button", { name: "Next ->" })).toBeDisabled();
    await page.getByLabel("Pages to include").fill("3, 1");
    await page.getByLabel("Name for document 1").fill("Agreement");
    await page.getByLabel("Name for document 2").fill("Appendix A");
    await snap(page, testInfo, "new-envelope-desktop");
    await page.setViewportSize({ height: 844, width: 390 });
    await snap(page, testInfo, "new-envelope-mobile");
    await page.setViewportSize({ height: 900, width: 1440 });

    await page.getByRole("button", { name: "Next ->" }).click();
    await expect(page).toHaveURL(/\/envelopes\/[^/]+\/signers$/);
    envelopeId = /\/envelopes\/([^/]+)\/signers$/.exec(page.url())?.[1] ?? "";
    expect(envelopeId).not.toBe("");

    const stored = await page.request.get(
      `/api/envelopes/${envelopeId}/document`,
    );

    expect(stored.status()).toBe(200);

    const document = await PDFDocument.load(await stored.body(), {
      updateMetadata: false,
    });

    expect(widths(document)).toEqual([601, 602, 703, 701]);
    expect(bookmarks(document)).toEqual([
      { page: 1, title: "Agreement" },
      { page: 3, title: "Appendix A" },
    ]);
  });

  await test.step("signers are saved to the address book only when asked, and picked from it", async () => {
    await page.getByLabel("Signer 1 name").fill("Cleo Client");
    await page.getByLabel("Signer 1 email").fill(signerEmail);
    // Nothing is saved by typing a signer in.
    expect(
      (await (await page.request.get("/api/address-book")).json()).total,
    ).toBe(0);
    await page
      .getByRole("button", { name: "Save Signer 1 to your address book" })
      .click();
    await expect(page.getByText("In your address book")).toBeVisible();

    // The copy recipient is added on the address book page, in a new tab.
    const bookPage = await context.newPage();

    watchPage(bookPage, problems);
    await bookPage.goto("/address-book");
    await expect(
      bookPage.locator(`[data-contact="${signerEmail}"]`),
    ).toBeVisible();
    await bookPage.getByRole("button", { name: "Add contact" }).click();
    await bookPage.getByLabel("Name").fill("Casey Copy");
    await bookPage.getByLabel("Email").fill(copyEmail);
    await bookPage.getByLabel(/Organization/).fill("Harbour Finance");
    await bookPage.getByRole("button", { name: "Save contact" }).click();
    await expect(
      bookPage.locator(`[data-contact="${copyEmail}"]`),
    ).toBeVisible();
    // The same address twice, however it is written, is refused.
    await bookPage.getByRole("button", { name: "Add contact" }).click();
    await bookPage.getByLabel("Name").fill("Casey Again");
    await bookPage.getByLabel("Email").fill(copyEmail.toUpperCase());
    await bookPage.getByRole("button", { name: "Save contact" }).click();
    await expect(
      bookPage.getByText(
        `${copyEmail.toUpperCase()} is already in your address book.`,
      ),
    ).toBeVisible();
    await bookPage.getByRole("button", { name: "Cancel" }).click();
    await snap(bookPage, testInfo, "address-book-desktop");
    await bookPage.setViewportSize({ height: 844, width: 390 });
    await snap(bookPage, testInfo, "address-book-mobile");
    await bookPage.close();

    await page.getByRole("button", { name: "+ Add a copy recipient" }).click();
    await page
      .getByRole("button", {
        name: "Choose Copy recipient 1 from your address book",
      })
      .click();

    const picker = page.getByRole("dialog", {
      name: "Choose from your address book",
    });

    // The signer is already on this envelope, so they cannot be picked twice.
    await expect(
      picker.getByRole("option", { name: /Cleo Client/ }),
    ).toHaveAttribute("aria-disabled", "true");
    await picker.getByRole("combobox").fill("harbour");
    await expect(picker.getByRole("option")).toHaveCount(1);
    await page.keyboard.press("Enter");
    await expect(picker).toBeHidden();
    await expect(page.getByLabel("Copy recipient 1 name")).toHaveValue(
      "Casey Copy",
    );
    await expect(page.getByLabel("Copy recipient 1 email")).toHaveValue(
      copyEmail,
    );
    await page.getByRole("button", { name: "Next →" }).click();
    await expect(page).toHaveURL(/\/prepare$/);
  });

  await test.step("a signature goes on an appendix page and it is sent", async () => {
    await expect(
      page.getByRole("img", { name: "Rendered PDF page 1" }),
    ).toBeVisible();
    await page.getByRole("button", { name: "Next page" }).click();
    await page.getByRole("button", { name: "Next page" }).click();
    await expect(page.getByText("Page 3 of 4")).toBeVisible();
    await expect(
      page.getByRole("img", { name: "Rendered PDF page 3" }),
    ).toBeVisible();
    await page.getByRole("button", { exact: true, name: "Signature" }).click();

    const target = page.getByLabel("Place Signature on page 3");
    const box = await target.boundingBox();

    expect(box).not.toBeNull();
    await target.click({
      position: { x: box!.width * 0.3, y: box!.height * 0.6 },
    });
    await expect(page.getByRole("status")).toHaveText("Saved");
    await page.getByRole("button", { name: "Next →" }).click();
    await expect(page).toHaveURL(/\/review$/);
    await page.getByLabel("Signing deadline").selectOption("7");
    await page.getByRole("button", { name: "Send envelope" }).click();

    const confirmation = page.getByRole("dialog", {
      name: "Send this envelope?",
    });

    await confirmation.getByRole("checkbox").check();
    await confirmation.getByRole("button", { name: "Send now" }).click();
    await expect(page).toHaveURL(new RegExp(`/envelopes/${envelopeId}$`));
    await expect(
      page.getByText(
        "Envelope created from 2 PDFs combined into one document: Agreement (pages 1–2), Appendix A (pages 3–4)",
      ),
    ).toBeVisible();
  });

  await test.step("the status report shows where it stands, with real counts and a safe CSV", async () => {
    await page.goto("/dashboard");
    await page.getByRole("link", { name: "Status report" }).click();
    await expect(page).toHaveURL(/\/reports$/);
    await expect(
      page.getByRole("heading", { name: "Showing 1–1 of 1 envelope" }),
    ).toBeVisible();

    await page.getByRole("link", { name: /Out for signature/ }).click();
    await expect(page).toHaveURL(/status=waiting/);
    await page.getByLabel("Deadline").selectOption("next_7_days");
    await expect(page).toHaveURL(/deadline=next_7_days/);
    await expect(
      page.locator(`[data-report-row="${envelopeId}"]`),
    ).toBeVisible();
    await expect(
      page.locator(`[data-report-row="${envelopeId}"]`),
    ).toContainText("Cleo Client");

    // The current recipient filter matches the signer whose turn it is.
    await page.getByLabel("Waiting on").fill("nobody-like-this");
    await page.getByRole("button", { name: "Apply" }).click();
    await expect(
      page.getByText("No envelopes match these filters"),
    ).toBeVisible();
    await page.getByLabel("Waiting on").fill(signerEmail);
    await page.getByRole("button", { name: "Apply" }).click();
    await expect(
      page.locator(`[data-report-row="${envelopeId}"]`),
    ).toBeVisible();
    await snap(page, testInfo, "report-desktop");

    const downloadPromise = page.waitForEvent("download");

    await page.getByRole("link", { name: /Download CSV/ }).click();

    const download = await downloadPromise;
    const csvBytes = await readFile((await download.path())!);
    const csv = csvBytes.toString("utf8");

    expect(download.suggestedFilename()).toMatch(
      /^envelope-status-report-\d{4}-\d{2}-\d{2}\.csv$/,
    );
    expect([...csvBytes.subarray(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
    expect(csv).toContain(envelopeId);
    // The title starts with "=", so it is kept as text.
    expect(csv).toContain(`,'${PACKET_TITLE},`);
    expect(csv).toContain(`,Cleo Client,${signerEmail},`);
    expect(csv.trim().split("\r\n")).toHaveLength(2);

    const response = await page.request.get(
      "/api/reports/envelopes?status=completed",
    );

    expect(response.headers()["content-type"]).toContain("text/csv");
    expect(response.headers()["cache-control"]).toContain("no-store");
    expect(response.headers()["x-report-rows"]).toBe("0");

    // Someone who is not signed in gets nothing.
    const stranger = await browser.newContext();

    expect(
      (await stranger.request.get("/api/reports/envelopes")).status(),
    ).toBe(401);
    expect((await stranger.request.get("/api/address-book")).status()).toBe(
      401,
    );
    await stranger.close();

    await page.setViewportSize({ height: 844, width: 390 });
    await snap(page, testInfo, "report-mobile");
    await page.setViewportSize({ height: 900, width: 1440 });
  });

  await test.step("a change from another site is refused", async () => {
    for (const request of [
      page.request.post("/api/address-book", {
        data: { email: "x@example.com", name: "X" },
        headers: {
          origin: "https://elsewhere.example",
          "sec-fetch-site": "cross-site",
        },
      }),
      page.request.post("/api/address-book", {
        form: { email: "x@example.com", name: "X" },
      }),
    ]) {
      expect((await request).status()).toBe(403);
    }
  });

  await test.step("the guest signs the appendix page and the packet is sealed once", async () => {
    const invitation = await waitForEmail({
      template: "signing_invitation",
      to: signerEmail,
    });
    const guest = await browser.newContext({
      viewport: { height: 900, width: 1440 },
    });
    const guestPage = await guest.newPage();

    watchPage(guestPage, problems);
    await guestPage.goto(extractLink(invitation.text, "/sign/"));

    const consent = guestPage.getByRole("dialog", { name: "Before you sign" });

    await consent
      .getByRole("checkbox", {
        name: "I agree to use electronic records and signatures",
      })
      .check();
    await consent.getByRole("button", { name: "Agree and continue" }).click();
    // The signing page opens where the signer's field is: the appendix.
    await expect(guestPage.getByText("Page 3 of 4")).toBeVisible();
    await expect(
      guestPage.getByRole("img", { name: "Rendered PDF page 3" }),
    ).toBeVisible();
    await expect(guestPage.getByText("Signature · Page 3")).toBeVisible();
    await guestPage
      .getByRole("button", { exact: true, name: "Signature" })
      .click();
    await guestPage
      .getByRole("dialog", { name: "Add your signature" })
      .getByRole("button", { name: "Apply signature" })
      .click();
    await guestPage.getByRole("button", { name: "Finish" }).click();
    await guestPage
      .getByRole("dialog", { name: "Finish signing?" })
      .getByRole("button", { name: "Finish signing" })
      .click();
    await expect(guestPage).toHaveURL(/\/sign\/[^/]+\/done/);
    await guest.close();

    await waitForEmail({ template: "completion_notification", to: copyEmail });

    const signed = await page.request.get(
      `/api/envelopes/${envelopeId}/download?type=signed`,
    );

    expect(signed.status()).toBe(200);

    const signedDocument = await PDFDocument.load(await signed.body(), {
      updateMetadata: false,
    });

    // The four pages, then the audit trail; the bookmarks survive sealing.
    expect(widths(signedDocument).slice(0, 4)).toEqual([601, 602, 703, 701]);
    expect(bookmarks(signedDocument)).toEqual([
      { page: 1, title: "Agreement" },
      { page: 3, title: "Appendix A" },
    ]);

    const certificate = await page.request.get(
      `/api/envelopes/${envelopeId}/download?type=evidence`,
    );
    const certificateText = await pdfText(await certificate.body());

    expect(certificateText).toContain(
      "combined in the sender's browser from 2 PDFs into the one source PDF above (4 pages)",
    );
    expect(certificateText).toContain(
      "1. Agreement: pages 1–2, from services-agreement.pdf",
    );
    expect(certificateText).toContain(
      "2. Appendix A: pages 3–4, from appendix-a_rates.pdf (pages 3, 1 of 3",
    );

    await page.goto("/reports?status=completed");
    await expect(
      page.locator(`[data-report-row="${envelopeId}"]`),
    ).toContainText("All 1 signed");
  });

  await test.step("the template step uses the address book too", async () => {
    await page.goto(`/envelopes/${envelopeId}`);
    await page.getByRole("button", { name: "Save as template" }).click();

    const saveDialog = page.getByRole("dialog", { name: "Save as a template" });

    await saveDialog.getByLabel("Template name").fill("Services packet");
    await saveDialog.getByRole("textbox", { name: /^Signer 1/ }).fill("Client");
    await saveDialog.getByRole("button", { name: "Save template" }).click();
    await expect(page.getByText("Saved as the template")).toBeVisible();
    await page.goto("/templates");
    await page.getByRole("link", { name: "Use template" }).click();
    await expect(page).toHaveURL(/\/templates\/[^/]+\/use$/);
    await page
      .getByRole("button", { name: "Choose Client from your address book" })
      .click();

    const picker = page.getByRole("dialog", {
      name: "Choose from your address book",
    });

    await picker.getByRole("option", { name: /Cleo Client/ }).click();
    await expect(page.getByLabel("Client name")).toHaveValue("Cleo Client");
    await expect(page.getByLabel("Client email")).toHaveValue(signerEmail);
    await page.getByRole("button", { name: "Create draft" }).click();
    await expect(page).toHaveURL(/\/envelopes\/[^/]+\/review$/);
  });

  expect(problems).toEqual([]);
  await context.close();
});
