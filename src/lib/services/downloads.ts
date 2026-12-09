import { createHash } from "node:crypto";

import {
  RECIPIENT_DOWNLOAD_LINK_TTL_SECONDS,
  type DownloadFileType,
} from "../types/domain.ts";
import { getEnv, type EnvSource } from "../utils/env.ts";
import { requireConfigValue } from "./service-config.ts";
import { hashOpaqueToken, issueOpaqueToken } from "./opaque-tokens.ts";

export type IssuedDownloadLink = {
  exp: number;
  fileType: DownloadFileType;
  iat: number;
  token: string;
  tokenHash: string;
  url: string;
  verificationBundleUrl?: string;
};

type DownloadTokenOptions = {
  env?: EnvSource;
};

type DownloadTokenConfig = {
  appUrl: string;
  defaultTtlSeconds: number;
};

function getDownloadTokenConfig({
  env = process.env,
}: DownloadTokenOptions = {}): DownloadTokenConfig {
  return {
    appUrl: requireConfigValue("downloads", "APP_URL", getEnv(env).appUrl),
    defaultTtlSeconds: RECIPIENT_DOWNLOAD_LINK_TTL_SECONDS,
  };
}

const BUNDLE_TOKEN_PREFIX = "bundle-v1.";

function pdfTokenForBundle(bundleToken: string): string {
  return createHash("sha256")
    .update("signudoc/verification-bundle/pdf-token/v1\0")
    .update(bundleToken)
    .digest("base64url");
}

/** A bundle token can derive its PDF token, but a PDF token cannot open a bundle. */
export function recipientDownloadCapability(token: string) {
  const verificationBundle = token.startsWith(BUNDLE_TOKEN_PREFIX);

  return {
    tokenHash: hashOpaqueToken(verificationBundle ? pdfTokenForBundle(token) : token),
    verificationBundle,
  };
}

export async function issueRecipientDownloadLink(
  {
    expiresInSeconds,
    fileType,
    includeVerificationBundle = false,
    issuedAt,
  }: {
    expiresInSeconds?: number;
    fileType: DownloadFileType;
    includeVerificationBundle?: boolean;
    issuedAt?: number;
  },
  options: DownloadTokenOptions = {},
): Promise<IssuedDownloadLink> {
  const config = getDownloadTokenConfig(options);
  const issuedToken = issueOpaqueToken({
    expiresInSeconds: expiresInSeconds ?? config.defaultTtlSeconds,
    issuedAt,
  });

  const bundleToken = fileType === "signed" && includeVerificationBundle
    ? BUNDLE_TOKEN_PREFIX + issuedToken.token
    : null;
  const token = bundleToken ? pdfTokenForBundle(bundleToken) : issuedToken.token;
  const downloadUrl = (value: string) =>
    new URL(`/api/download/${value}`, config.appUrl).toString();

  return {
    ...issuedToken,
    fileType,
    token,
    tokenHash: bundleToken ? hashOpaqueToken(token) : issuedToken.tokenHash,
    url: downloadUrl(token),
    ...(bundleToken ? { verificationBundleUrl: downloadUrl(bundleToken) } : {}),
  };
}
