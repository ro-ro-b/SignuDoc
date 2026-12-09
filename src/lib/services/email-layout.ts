import { buildBrandPalette, DEFAULT_BRAND_PALETTE } from "../brand-color.ts";
import type { Branding } from "../branding.ts";
import { escapeHtml } from "../utils/html.ts";

export type EmailPresentation = {
  heading: string;
  preheader?: string;
};

type EmailBrandColors = Pick<Branding, "hosted" | "brandColor">;

const TABLE = 'cellpadding="0" cellspacing="0" border="0"';
const LAYOUT_TABLE = `role="presentation" ${TABLE}`;
const FONT_FAMILY = "Arial, Helvetica, sans-serif";
const INK = "#1c1d2b";
const MUTED = "#575a6e";
const PAPER = "#ffffff";
const PAGE = "#f3f4f8";
const BORDER = "#e6e7ee";

function emailPalette(branding?: EmailBrandColors) {
  const color = branding?.hosted ? null : branding?.brandColor;
  return (color && buildBrandPalette(color)) || DEFAULT_BRAND_PALETTE;
}

/** Email links must stand on their own in the recipient's email client. */
export function emailWebUrl(value: string, base?: string): string | null {
  try {
    const url = new URL(value, base);

    if (
      (url.protocol === "https:" || url.protocol === "http:") &&
      !url.username &&
      !url.password
    ) {
      return url.href;
    }
  } catch {
    return null;
  }

  return null;
}

export function emailAction(
  label: string,
  url: string,
  branding?: EmailBrandColors,
): string {
  const href = emailWebUrl(url);
  const text = escapeHtml(label);

  if (!href) {
    return `<p><strong>${text}</strong><br />This action link is unavailable.</p>`;
  }

  const { accent } = emailPalette(branding);
  return [
    `<table ${LAYOUT_TABLE} width="100%"><tr><td style="padding:4px 0 20px;">`,
    `<table ${LAYOUT_TABLE}><tr><td align="center" bgcolor="${accent}" style="background-color:${accent};border-radius:6px;mso-padding-alt:14px 20px;">`,
    `<a href="${escapeHtml(href)}" style="display:inline-block;padding:14px 20px;color:#ffffff;font-family:${FONT_FAMILY};font-size:16px;font-weight:bold;line-height:20px;text-decoration:none;mso-padding-alt:0;">${text}</a>`,
    "</td></tr></table></td></tr></table>",
  ].join("");
}

export function emailCode(code: string): string {
  return [
    `<table ${LAYOUT_TABLE} width="100%"><tr><td style="padding:4px 0 20px;">`,
    `<table ${LAYOUT_TABLE}><tr><td bgcolor="#f6f6fa" style="padding:14px 20px;background-color:#f6f6fa;border:1px solid ${BORDER};border-radius:6px;">`,
    `<strong style="color:${INK};font-family:Consolas, 'Courier New', monospace;font-size:26px;line-height:32px;letter-spacing:0.08em;">${escapeHtml(code)}</strong>`,
    "</td></tr></table></td></tr></table>",
  ].join("");
}

export function emailDetails(
  rows: ReadonlyArray<readonly [string, string]>,
): string {
  if (rows.length === 0) {
    return "";
  }

  const cells = rows
    .map(([label, value], index) => {
      const border = index ? `border-top:1px solid ${BORDER};` : "";

      return [
        "<tr>",
        `<th scope="row" width="38%" align="left" valign="top" style="padding:10px 8px 10px 12px;${border}color:${MUTED};font-weight:normal;overflow-wrap:anywhere;word-break:break-word;">${escapeHtml(label)}</th>`,
        `<td valign="top" style="padding:10px 12px 10px 0;${border}color:${INK};font-weight:bold;overflow-wrap:anywhere;word-break:break-word;">${escapeHtml(value)}</td>`,
        "</tr>",
      ].join("");
    })
    .join("");

  return [
    `<table ${LAYOUT_TABLE} width="100%"><tr><td style="padding:4px 0 20px;">`,
    `<table ${TABLE} width="100%" bgcolor="#f6f6fa" style="background-color:#f6f6fa;border:1px solid ${BORDER};border-radius:6px;table-layout:fixed;font-family:${FONT_FAMILY};font-size:14px;line-height:21px;">`,
    cells,
    "</table></td></tr></table>",
  ].join("");
}

export function renderEmailLayout(input: {
  branding: Branding;
  footerHtml: string;
  htmlBody: string;
  logoUrl: string | null;
  presentation?: EmailPresentation;
}): string {
  const { branding, footerHtml, htmlBody, logoUrl, presentation } = input;
  const palette = emailPalette(branding);
  const brandName = escapeHtml(branding.productName);
  const heading = presentation?.heading
    ? `<h1 class="email-title" style="margin:12px 0 0;color:${INK};font-size:30px;font-weight:bold;line-height:1.2;overflow-wrap:anywhere;">${escapeHtml(presentation.heading)}</h1>`
    : "";
  const preheader = presentation?.preheader
    ? `<div aria-hidden="true" style="display:none;mso-hide:all;max-height:0;max-width:0;overflow:hidden;opacity:0;font-size:1px;line-height:1px;">${escapeHtml(presentation.preheader)}</div>`
    : "";
  const logo = logoUrl
    ? `<img src="${escapeHtml(logoUrl)}" alt="" height="36" style="display:block;margin:0 0 10px;width:auto;max-width:200px;height:36px;border:0;" />`
    : "";
  const footer = footerHtml
    ? `<tr><td style="padding:16px 12px 0;color:${MUTED};font-family:${FONT_FAMILY};font-size:14px;line-height:22px;overflow-wrap:anywhere;word-break:break-word;">${footerHtml}</td></tr>`
    : "";

  return [
    '<!doctype html><html lang="en"><head>',
    '<meta charset="utf-8" /><meta name="viewport" content="width=device-width, initial-scale=1" />',
    `<title>${brandName}</title>`,
    "<style>",
    ".email-copy p{margin:0 0 16px}.email-copy p:last-child{margin-bottom:0}",
    "@media only screen and (max-width:480px){.email-inset{padding-left:20px!important;padding-right:20px!important}.email-title{font-size:26px!important}}",
    "</style></head>",
    `<body style="margin:0;padding:0;background-color:${PAGE};">`,
    preheader,
    `<table ${LAYOUT_TABLE} width="100%" bgcolor="${PAGE}" style="width:100%;background-color:${PAGE};"><tr><td align="center" style="padding:24px 12px 32px;">`,
    `<!--[if mso]><table ${LAYOUT_TABLE} width="600"><tr><td><![endif]-->`,
    `<table ${LAYOUT_TABLE} width="100%" style="width:100%;max-width:600px;table-layout:fixed;"><tr><td>`,
    `<table ${LAYOUT_TABLE} width="100%" bgcolor="${PAPER}" style="background-color:${PAPER};border:1px solid ${BORDER};border-radius:6px;table-layout:fixed;">`,
    `<tr><td class="email-inset" bgcolor="${palette.accentSofter}" style="padding:22px 28px;border-top:4px solid ${palette.accent};border-bottom:1px solid ${BORDER};border-radius:6px 6px 0 0;background-color:${palette.accentSofter};font-family:${FONT_FAMILY};">`,
    logo,
    `<div style="color:${palette.accentInk};font-size:15px;font-weight:bold;line-height:22px;overflow-wrap:anywhere;word-break:break-word;">${brandName}</div>`,
    heading,
    "</td></tr>",
    `<tr><td class="email-copy email-inset" style="padding:24px 28px 28px;color:${INK};font-family:${FONT_FAMILY};font-size:16px;line-height:25px;overflow-wrap:anywhere;word-break:break-word;">${htmlBody}</td></tr>`,
    "</table></td></tr>",
    footer,
    "</table><!--[if mso]></td></tr></table><![endif]--></td></tr></table>",
    "</body></html>",
  ].join("");
}
