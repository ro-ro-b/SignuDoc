import assert from "node:assert/strict";
import { test } from "node:test";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { verifyCode, type ProviderSettings } from "./enterprise-provider.ts";

test("only a fresh Auth0 ID token signed for the pinned client, issuer, nonce and tenant-wide subject can confirm a member", async () => {
  const { publicKey, privateKey } = await generateKeyPair("RS256");
  const foreign = await generateKeyPair("RS256");
  const jwk = {
    ...(await exportJWK(publicKey)),
    kid: "id",
    alg: "RS256",
    use: "sig",
  };
  const p: ProviderSettings = {
    issuer: "https://test.au.auth0.com/",
    clientId: "client",
    secret: "fixture",
    manager: "m2m",
    managerSecret: "fixture",
    callback: "https://workspace.test/api/workspace/enterprise/callback",
  };
  const now = Date.now(),
    at = Math.floor(now / 1000);
  const expected = {
    sub: "auth0|test",
    iat: at,
    exp: at + 60,
    iss: p.issuer,
    aud: p.clientId,
    nonce: "n",
  };
  const cases = [
    { iss: "https://other.auth0.com/" },
    { sub: "other", email: "same@example.test" },
    { aud: "another" },
    { aud: [p.clientId, "other"] },
    { azp: "other" },
    { nonce: "another" },
    { exp: at - 1 },
    { iat: at - 400 },
    { nbf: at + 90 },
    { org_id: "org_Other" },
    { org_name: "name" },
  ];
  for (const change of [{}, ...cases, { foreign: true }]) {
    const token = await new SignJWT({ ...expected, ...change })
      .setProtectedHeader({ kid: "id", alg: "RS256" })
      .sign("foreign" in change ? foreign.privateKey : privateKey);
    const transport: typeof fetch = async (url) =>
      Response.json(
        String(url).endsWith("oauth/token")
          ? { id_token: token }
          : { keys: [jwk] },
      );
    const check = verifyCode(
      p,
      "code",
      "verifier",
      "n",
      expected.sub,
      now,
      transport,
    );
    if (Object.keys(change).length) await assert.rejects(check);
    else await check;
  }
});
