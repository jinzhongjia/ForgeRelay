import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  __clearAccessKeyCacheForTests,
  checkCsrf,
  verifyAccessJwt,
  verifyAccessJwtDetailed,
} from "./auth";
import { base64urlEncode } from "../security/crypto";

const NOW_MS = 1_700_000_000_000;
const NOW_S = Math.floor(NOW_MS / 1000);
const TEAM_DOMAIN = "team.example.com";
const AUD = "test-access-aud";
const KID = "test-key-1";

let privateKey: CryptoKey;
let otherPrivateKey: CryptoKey;
let publicJwk: Record<string, unknown>;

beforeAll(async () => {
  const pair = (await crypto.subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256",
    },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;
  privateKey = pair.privateKey;
  const other = (await crypto.subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256",
    },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;
  otherPrivateKey = other.privateKey;
  const exported = (await crypto.subtle.exportKey("jwk", pair.publicKey)) as JsonWebKey;
  publicJwk = { ...exported, kid: KID, use: "sig", alg: "RS256" } as Record<string, unknown>;
});

beforeEach(() => {
  __clearAccessKeyCacheForTests();
});

function makeJwksFetch(calls: string[] = []) {
  return (async (input: unknown): Promise<Response> => {
    const url = String(input);
    calls.push(url);
    return Response.json({ keys: [publicJwk] });
  }) as never;
}

async function signToken(
  payloadOverrides: Record<string, unknown> = {},
  key: CryptoKey = privateKey,
): Promise<string> {
  const headerSegment = base64urlEncode(JSON.stringify({ alg: "RS256", typ: "JWT", kid: KID }));
  const payloadSegment = base64urlEncode(
    JSON.stringify({
      email: "me@example.com",
      aud: AUD,
      exp: NOW_S + 3600,
      nbf: NOW_S - 60,
      iat: NOW_S - 60,
      sub: "user-1",
      ...payloadOverrides,
    }),
  );
  const signingInput = `${headerSegment}.${payloadSegment}`;
  const signature = new Uint8Array(
    await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, new TextEncoder().encode(signingInput)),
  );
  return `${signingInput}.${base64urlEncode(signature)}`;
}

function requestWithToken(token: string): Request {
  return new Request("https://hub.test/", {
    headers: { "Cf-Access-Jwt-Assertion": token },
  });
}

function verifyOptions(calls?: string[]) {
  return {
    teamDomain: TEAM_DOMAIN,
    aud: AUD,
    fetch: makeJwksFetch(calls),
    now: () => NOW_MS,
  };
}

describe("verifyAccessJwt", () => {
  it("returns the email for a valid RS256 token and fetches the JWKS once", async () => {
    const calls: string[] = [];
    const token = await signToken();
    const first = await verifyAccessJwt(requestWithToken(token), verifyOptions(calls));
    expect(first).toEqual({ email: "me@example.com" });
    expect(calls).toEqual([`https://${TEAM_DOMAIN}/cdn-cgi/access/certs`]);

    // Second verification reuses the in-memory JWKS cache.
    const second = await verifyAccessJwt(requestWithToken(token), verifyOptions(calls));
    expect(second).toEqual({ email: "me@example.com" });
    expect(calls).toHaveLength(1);
  });

  it("accepts an aud array containing the expected audience", async () => {
    const token = await signToken({ aud: ["someone-else", AUD] });
    await expect(verifyAccessJwt(requestWithToken(token), verifyOptions())).resolves.toEqual({
      email: "me@example.com",
    });
  });

  it("rejects a token with the wrong audience", async () => {
    const token = await signToken({ aud: "wrong-aud" });
    await expect(verifyAccessJwt(requestWithToken(token), verifyOptions())).resolves.toBeNull();
  });

  it("rejects an expired token (beyond the 60s skew)", async () => {
    const token = await signToken({ exp: NOW_S - 3600, nbf: NOW_S - 7200 });
    await expect(verifyAccessJwt(requestWithToken(token), verifyOptions())).resolves.toBeNull();
  });

  it("accepts a token expired within the 60s skew", async () => {
    const token = await signToken({ exp: NOW_S - 30, nbf: NOW_S - 7200 });
    await expect(verifyAccessJwt(requestWithToken(token), verifyOptions())).resolves.toEqual({
      email: "me@example.com",
    });
  });

  it("rejects a token that is not yet valid (beyond skew)", async () => {
    const token = await signToken({ nbf: NOW_S + 3600 });
    await expect(verifyAccessJwt(requestWithToken(token), verifyOptions())).resolves.toBeNull();
  });

  it("rejects a token signed with a different key (bad signature)", async () => {
    const token = await signToken({}, otherPrivateKey);
    await expect(verifyAccessJwt(requestWithToken(token), verifyOptions())).resolves.toBeNull();
  });

  it("rejects a tampered payload", async () => {
    const token = await signToken();
    const [header, , signature] = token.split(".") as [string, string, string];
    const forgedPayload = base64urlEncode(
      JSON.stringify({ email: "attacker@example.com", aud: AUD, exp: NOW_S + 3600 }),
    );
    const forged = `${header}.${forgedPayload}.${signature}`;
    await expect(verifyAccessJwt(requestWithToken(forged), verifyOptions())).resolves.toBeNull();
  });

  it("rejects missing, malformed and non-RS256 tokens", async () => {
    await expect(
      verifyAccessJwt(new Request("https://hub.test/"), verifyOptions()),
    ).resolves.toBeNull();
    await expect(
      verifyAccessJwt(requestWithToken("not-a-jwt"), verifyOptions()),
    ).resolves.toBeNull();
    const wrongAlgHeader = base64urlEncode(JSON.stringify({ alg: "HS256", kid: KID }));
    const payload = base64urlEncode(
      JSON.stringify({ email: "me@example.com", aud: AUD, exp: NOW_S + 3600 }),
    );
    await expect(
      verifyAccessJwt(requestWithToken(`${wrongAlgHeader}.${payload}.AAAA`), verifyOptions()),
    ).resolves.toBeNull();
  });

  it("returns dev@local when the dev bypass is enabled", async () => {
    const bare = new Request("https://hub.test/");
    await expect(verifyAccessJwt(bare, { devBypass: true })).resolves.toEqual({ email: "dev@local" });
    await expect(verifyAccessJwt(bare, { devBypass: "1" })).resolves.toEqual({ email: "dev@local" });
    await expect(
      verifyAccessJwt(bare, { env: { DEV_ALLOW_UNAUTHENTICATED: "1" } }),
    ).resolves.toEqual({ email: "dev@local" });
    await expect(
      verifyAccessJwt(bare, { DEV_ALLOW_UNAUTHENTICATED: "1" }),
    ).resolves.toEqual({ email: "dev@local" });
  });

  it("F12: fails closed when the expected ACCESS_AUD or team domain is empty", async () => {
    const token = await signToken();
    // Valid token, but no audience configured -> null (no JWKS call needed).
    await expect(
      verifyAccessJwt(requestWithToken(token), {
        teamDomain: TEAM_DOMAIN,
        aud: "",
        fetch: makeJwksFetch(),
        now: () => NOW_MS,
      }),
    ).resolves.toBeNull();
    await expect(
      verifyAccessJwt(requestWithToken(token), {
        teamDomain: TEAM_DOMAIN,
        fetch: makeJwksFetch(),
        now: () => NOW_MS,
      }),
    ).resolves.toBeNull();
    // Audience configured, but no team domain -> null.
    await expect(
      verifyAccessJwt(requestWithToken(token), {
        teamDomain: "",
        aud: AUD,
        fetch: makeJwksFetch(),
        now: () => NOW_MS,
      }),
    ).resolves.toBeNull();
    // Dev bypass is the only exception to the empty-config failure.
    await expect(
      verifyAccessJwt(requestWithToken(token), { aud: "", teamDomain: "", devBypass: true }),
    ).resolves.toEqual({ email: "dev@local" });
  });

  it("does not bypass when the dev flag is not \"1\"", async () => {
    const bare = new Request("https://hub.test/");
    await expect(verifyAccessJwt(bare, { devBypass: false })).resolves.toBeNull();
    await expect(
      verifyAccessJwt(bare, { env: { DEV_ALLOW_UNAUTHENTICATED: "0" } }),
    ).resolves.toBeNull();
  });
});

describe("verifyAccessJwtDetailed failure reasons (Fix 8)", () => {
  it("classifies missing header, aud mismatch, expired, bad signature, misconfigured", async () => {
    // Missing header.
    await expect(
      verifyAccessJwtDetailed(new Request("https://hub.test/"), verifyOptions()),
    ).resolves.toEqual({ user: null, reason: "missing_header" });

    // AUD mismatch.
    const wrongAud = await signToken({ aud: "wrong-aud" });
    await expect(
      verifyAccessJwtDetailed(requestWithToken(wrongAud), verifyOptions()),
    ).resolves.toMatchObject({ reason: "aud_mismatch" });

    // Expired (beyond skew).
    const expired = await signToken({ exp: NOW_S - 3600, nbf: NOW_S - 7200 });
    await expect(
      verifyAccessJwtDetailed(requestWithToken(expired), verifyOptions()),
    ).resolves.toMatchObject({ reason: "expired" });

    // Bad signature (claims fine, wrong key).
    const badSig = await signToken({}, otherPrivateKey);
    await expect(
      verifyAccessJwtDetailed(requestWithToken(badSig), verifyOptions()),
    ).resolves.toMatchObject({ reason: "bad_signature" });

    // Misconfigured: no AUD configured.
    const valid = await signToken();
    await expect(
      verifyAccessJwtDetailed(requestWithToken(valid), {
        teamDomain: TEAM_DOMAIN,
        aud: "",
        fetch: makeJwksFetch(),
        now: () => NOW_MS,
      }),
    ).resolves.toMatchObject({ reason: "misconfigured" });

    // Success.
    await expect(
      verifyAccessJwtDetailed(requestWithToken(valid), verifyOptions()),
    ).resolves.toEqual({ user: { email: "me@example.com" }, reason: "ok" });
  });
});

describe("checkCsrf", () => {
  const publicUrl = "https://hub.test";

  it("allows GET regardless of Origin", () => {
    const request = new Request("https://hub.test/panel/devices", {
      headers: { Origin: "https://evil.example" },
    });
    expect(checkCsrf(request, publicUrl)).toBe(true);
  });

  it("allows a POST whose Origin matches the public URL origin", () => {
    const request = new Request("https://hub.test/panel/devices", {
      method: "POST",
      headers: { Origin: "https://hub.test" },
      body: new URLSearchParams({ a: "1" }),
    });
    expect(checkCsrf(request, publicUrl)).toBe(true);
  });

  it("rejects a POST from a cross origin", () => {
    const request = new Request("https://hub.test/panel/devices", {
      method: "POST",
      headers: { Origin: "https://evil.example" },
      body: new URLSearchParams({ a: "1" }),
    });
    expect(checkCsrf(request, publicUrl)).toBe(false);
  });

  it("falls back to Sec-Fetch-Site: same-origin when Origin is absent", () => {
    const sameOrigin = new Request("https://hub.test/panel/devices", {
      method: "POST",
      headers: { "Sec-Fetch-Site": "same-origin" },
      body: new URLSearchParams({ a: "1" }),
    });
    expect(checkCsrf(sameOrigin, publicUrl)).toBe(true);

    const crossSite = new Request("https://hub.test/panel/devices", {
      method: "POST",
      headers: { "Sec-Fetch-Site": "cross-site" },
      body: new URLSearchParams({ a: "1" }),
    });
    expect(checkCsrf(crossSite, publicUrl)).toBe(false);
  });

  it("rejects a POST with neither Origin nor Sec-Fetch-Site same-origin", () => {
    const request = new Request("https://hub.test/panel/devices", {
      method: "POST",
      body: new URLSearchParams({ a: "1" }),
    });
    expect(checkCsrf(request, publicUrl)).toBe(false);
  });
});
