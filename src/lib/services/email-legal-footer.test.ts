import assert from "node:assert/strict";
import { test } from "node:test";

import {
  buildBrandPalette,
  contrastRatio,
  DEFAULT_BRAND_COLOR,
} from "../brand-color.ts";
import { HOSTED_BRANDING, type Branding } from "../branding.ts";
import { emailAction, emailCode, emailDetails } from "./email-layout.ts";
import { withUserEmailLegalFooter } from "./email-legal-footer.ts";

const env = { APP_URL: "https://sign.acme.com" };
const body = { htmlBody: "<p>Hello</p>", textBody: "Hello" };

const neutral: Branding = {
  brandColor: null,
  contactUrl: null,
  hosted: false,
  logoUrl: null,
  organizationName: "Acme Corp",
  privacyUrl: null,
  productName: "Acme Corp",
  signupAvailable: true,
  supportAddress: null,
  termsUrl: null,
};

test("the hosted service links to its own terms, privacy and contact pages", () => {
  const result = withUserEmailLegalFooter(body, HOSTED_BRANDING, env);

  assert.equal(
    result.textBody,
    [
      "Hello",
      "",
      "Terms of Service:",
      "https://sign.acme.com/terms",
      "",
      "Privacy Policy:",
      "https://sign.acme.com/privacy",
      "",
      "Contact:",
      "https://sign.acme.com/contact",
    ].join("\n"),
  );
  assert.match(
    result.htmlBody,
    /<a href="https:\/\/sign\.acme\.com\/terms"[^>]*>Terms of Service<\/a>/,
  );
  assert.doesNotMatch(result.textBody, /Sent by|Sent using/);
});

test("a neutral install with nothing else set links its signer privacy notice and says who sent the message", () => {
  const result = withUserEmailLegalFooter(body, neutral, env);

  assert.equal(
    result.textBody,
    [
      "Hello",
      "",
      "Privacy notice:",
      "https://sign.acme.com/signer-privacy",
      "",
      "Sent by Acme Corp using SignuDoc.",
    ].join("\n"),
  );
});

test("a neutral install links to the organization's own pages and support address", () => {
  const result = withUserEmailLegalFooter(
    body,
    {
      ...neutral,
      privacyUrl: "https://acme.com/privacy",
      supportAddress: "help@acme.com",
      termsUrl: "https://acme.com/terms",
    },
    env,
  );

  assert.equal(
    result.textBody,
    [
      "Hello",
      "",
      "Terms of Service:",
      "https://acme.com/terms",
      "",
      "Privacy Policy:",
      "https://acme.com/privacy",
      "",
      "Questions? Contact help@acme.com.",
      "",
      "Sent by Acme Corp using SignuDoc.",
    ].join("\n"),
  );
  assert.match(
    result.htmlBody,
    /<a href="mailto:help@acme\.com"[^>]*>help@acme\.com<\/a>/,
  );
});

test("an install that has not been named yet does not invent a name", () => {
  const result = withUserEmailLegalFooter(
    body,
    { ...neutral, organizationName: null, productName: "SignuDoc" },
    env,
  );

  assert.match(result.textBody, /\n\nSent using SignuDoc\.$/);
  assert.doesNotMatch(result.textBody, /Acme/);
});

test("the organization's name and links are escaped in the HTML part", () => {
  const result = withUserEmailLegalFooter(
    body,
    {
      ...neutral,
      organizationName: "Harbour & <Finch>",
      termsUrl: 'https://acme.com/terms?a=1&b="2"',
    },
    env,
  );

  assert.match(result.htmlBody, /Sent by Harbour &amp; &lt;Finch&gt; using/);
  assert.doesNotMatch(result.htmlBody, /<Finch>/);
  assert.doesNotMatch(result.htmlBody, /b="2"/);
  // The plain-text part is not HTML and carries the name as it is.
  assert.match(result.textBody, /Sent by Harbour & <Finch> using SignuDoc\./);
});

test("a neutral install with no links does not need to know its own URL", () => {
  assert.doesNotThrow(() => withUserEmailLegalFooter(body, neutral, {}));
});

test("absolute legal links work without a configured site URL", () => {
  const result = withUserEmailLegalFooter(
    body,
    {
      ...neutral,
      contactUrl: "/contact",
      termsUrl: "https://acme.com/terms",
    },
    {},
  );

  assert.match(result.htmlBody, /href="https:\/\/acme\.com\/terms"/);
  assert.match(
    result.textBody,
    /\nTerms of Service:\nhttps:\/\/acme\.com\/terms/,
  );
  assert.doesNotMatch(result.htmlBody, /signer-privacy|href="\/contact/);
  assert.doesNotMatch(result.textBody, /signer-privacy|\/contact/);
});

test("an install with a logo puts it at the top of the HTML part only", () => {
  const result = withUserEmailLegalFooter(
    body,
    {
      ...neutral,
      logoUrl: "/api/brand/logo?v=0123456789abcdef",
      productName: 'Acme "Signing" & Co',
    },
    env,
  );

  const logo = result.htmlBody.indexOf(
    '<img src="https://sign.acme.com/api/brand/logo?v=0123456789abcdef" alt=""',
  );
  const name = result.htmlBody.indexOf(
    ">Acme &quot;Signing&quot; &amp; Co</div>",
  );
  const copy = result.htmlBody.indexOf("<p>Hello</p>");
  assert.ok(logo >= 0 && name > logo && copy > name);
  assert.doesNotMatch(result.textBody, /logo/);
});

test("without the site's address there is nowhere to fetch a logo from", () => {
  const result = withUserEmailLegalFooter(
    body,
    { ...neutral, logoUrl: "/api/brand/logo?v=0123456789abcdef" },
    {},
  );

  assert.doesNotMatch(result.htmlBody, /<img/);
});

test("the letterhead keeps the provider and message legible without images", () => {
  const palette = buildBrandPalette("#ffdd22");
  assert.ok(palette);
  const result = withUserEmailLegalFooter(
    {
      ...body,
      presentation: {
        heading: 'Review "Order 2"',
        preheader: "Check <this> & sign",
      },
    },
    { ...neutral, brandColor: "#ffdd22" },
    env,
  );

  assert.match(result.htmlBody, /^<!doctype html><html lang="en">/);
  assert.match(
    result.htmlBody,
    /width="100%" style="width:100%;max-width:600px;/,
  );
  assert.match(result.htmlBody, /<h1 [^>]+>Review &quot;Order 2&quot;<\/h1>/);
  assert.match(
    result.htmlBody,
    /aria-hidden="true" style="display:none;[^"]*">Check &lt;this&gt; &amp; sign<\/div>/,
  );
  assert.ok(result.htmlBody.includes(`border-top:4px solid ${palette.accent}`));
  assert.ok(
    result.htmlBody.includes(`color:${palette.accentInk};font-size:15px`),
  );
  assert.ok(contrastRatio(palette.accentInk, palette.accentSofter) >= 4.5);
  assert.match(result.htmlBody, />Acme Corp<\/div>/);
  assert.doesNotMatch(result.htmlBody, /<img/);
  assert.equal(result.htmlBody.match(/<!doctype html>/g)?.length, 1);
  assert.equal(
    result.htmlBody.match(/Sent by Acme Corp using SignuDoc/g)?.length,
    1,
  );
  assert.doesNotMatch(result.textBody, /Order 2|Check <this>/);
});

test("invalid brand values and unrelated logo origins are dropped", () => {
  const result = withUserEmailLegalFooter(
    body,
    {
      ...neutral,
      brandColor: "red;display:none",
      contactUrl: "javascript:void(0)",
      logoUrl: "https://other.example.test/logo.png",
      termsUrl: "https://user:password@acme.com/terms",
    },
    env,
  );

  assert.ok(
    result.htmlBody.includes(`border-top:4px solid ${DEFAULT_BRAND_COLOR}`),
  );
  assert.doesNotMatch(
    `${result.htmlBody}\n${result.textBody}`,
    /red;display:none|javascript:|password@acme|<img/,
  );
});

test("the action uses only safe standalone links and escapes both link and label", () => {
  const action = emailAction(
    "Review & sign",
    "https://example.test/sign?a=1&b=2",
    { ...neutral, brandColor: "#ffdd22" },
  );
  const palette = buildBrandPalette("#ffdd22");
  assert.ok(palette);
  assert.match(action, /href="https:\/\/example\.test\/sign\?a=1&amp;b=2"/);
  assert.match(action, />Review &amp; sign<\/a>/);
  assert.ok(action.includes(`bgcolor="${palette.accent}"`));
  assert.ok(contrastRatio(palette.accent, "#ffffff") >= 4.5);
  assert.match(emailAction("Sign", "http://localhost:3000/sign"), /<a href=/);

  for (const url of [
    "/sign/1",
    "javascript:void(0)",
    "https://user@example.test",
  ]) {
    const fallback = emailAction("Review <document>", url);
    assert.match(fallback, /Review &lt;document&gt;.*link is unavailable/);
    assert.doesNotMatch(fallback, /href=|<a[\s>]/);
  }
});

test("verification codes stay in one text node and detail table rows escape their text", () => {
  const code = emailCode("028463");
  assert.match(code, /<strong[^>]*>028463<\/strong>/);
  assert.equal(code.match(/028463/g)?.length, 1);
  assert.match(emailCode("1<2"), />1&lt;2<\/strong>/);

  const details = emailDetails([["Quote & version", "<QS-12>"]]);
  assert.match(details, /<th scope="row"[^>]*>Quote &amp; version<\/th>/);
  assert.match(details, /<td[^>]*>&lt;QS-12&gt;<\/td>/);
  assert.equal(emailDetails([]), "");
});
