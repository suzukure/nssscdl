import { beforeAll, expect, it, vi } from "vitest";
import { GoogleOidc } from "../../src/infrastructure/student-google-oidc";
import { StudentGoogleProvider, type GoogleConsumeCommand } from "../../src/application/student-google-provider";
import { hashStudentAuthToken, createStudentPkceChallenge } from "../../src/application/student-auth-primitives";

import { signer, settings } from "../integration/student-google-fixture";

let fixture: Awaited<ReturnType<typeof signer>>;
beforeAll(async () => { fixture = await signer(); });
const state = "A".repeat(43);
const browser = { preauthHash: "a".repeat(64), platformIp: "192.0.2.1" };
const now = 1800000000;
const original = { claimedAt: now, createdAt: now, expiresAt: now + 600, invitationHash: null,
  browserCreatedAt: now, browserExpiresAt: now + 1800 };
const claims = { iss: settings.issuer, sub: "student", email: "A@GMAIL.COM", email_verified: true,
  aud: "client", nonce: state, exp: now + 1, iat: now, nbf: now };
async function run(patch = {}, mode = "") {
  const calls: string[] = [];
  const h = { kid: "key", alg: mode === "alg" ? "HS256" : "RS256", jku: "https://ignored.invalid" };
  const id_token = await fixture.sign(h, { ...claims, ...patch }, mode === "signature");
  const request = vi.fn(async (url, init) => {
    if (!init) throw new Error();
    calls.push(url);
    if (mode === "timeout") return new Promise<Response>((_, reject) => {
      init.signal.addEventListener("abort", () => reject(new Error()));
    });
    if (mode === "lost") throw new Error(settings.clientSecret);
    if (url === settings.keysEndpoint) return Response.json({ keys: [{ ...fixture.key, kid: mode === "kid" ? "other" : "key" }] },
      { status: mode === "keys" ? 503 : 200 });
    if (mode === "grant") return Response.json({ error: "invalid_grant" }, { status: 400 });
    return Response.json(mode === "missing" ? {} : mode === "conflict" ? { error: "private", id_token } : { id_token });
  });
  let consumed: GoogleConsumeCommand | undefined;
  const app = new StudentGoogleProvider({ async reserveGoogleSource() {
    calls.push("reserve");
    return { status: "committed" };
  } }, { async execute(c) {
    calls.push(c.kind);
    if (mode === "unknown") return { status: "unknown", code: "SERVICE_UNAVAILABLE" };
    if (c.kind === "code") return { status: "committed", kind: "code", id: "id",
      nonceHash: await hashStudentAuthToken(state), verifier: state, redirectUri: settings.redirectUri, original };
    return { status: "committed", kind: "terminate" };
  } }, new GoogleOidc(mode === "timeout" ? { ...settings, timeoutMs: 1 } : settings, request), { async execute(command) {
    calls.push("consume");
    consumed = command;
    return { status: "committed", kind: "proof", sourceId: "id", createdAt: now, expiresAt: now + 600 };
  } });
  const clock = vi.spyOn(Date, "now").mockReturnValue(now * 1000);
  try {
    const result = await app.callback(browser, state, "code&");
    if (mode !== "unknown") {
      expect(request.mock.calls[0][1]).toMatchObject({ method: "POST", redirect: "error" });
      expect(Object.fromEntries(new URLSearchParams(request.mock.calls[0][1].body))).toEqual({
        grant_type: "authorization_code", code: "code&", client_id: "client", client_secret: "private",
        redirect_uri: settings.redirectUri, code_verifier: state });
    }
    return { result, calls, ...(consumed ? { consumed } : {}) };
  } finally {
    clock.mockRestore();
  }
}
const order = ["reserve", "code", settings.tokenEndpoint, settings.keysEndpoint];
it.each([{}, { email: "A@school.org", hd: "workspace.org", aud: ["other", "client"], azp: "client" }])(
  "prepares only the verified identity %j", async patch => {
    const email = patch.email ?? claims.email;
    expect(await run(patch)).toEqual({ calls: [...order, "consume"], result: { status: "committed", kind: "proof" },
      consumed: {
        preauthHash: browser.preauthHash, oldSession: null, sessionId: expect.any(String),
        sessionHash: expect.stringMatching(/^[0-9a-f]{64}$/),
        claim: { kind: "terminate", id: "id", preauthHash: browser.preauthHash, verifier: state,
          stateHash: await hashStudentAuthToken(state), nonceHash: await hashStudentAuthToken(state),
          redirectUri: settings.redirectUri, original },
        identity: { issuer: settings.issuer, subject: "student",
          verifiedEmail: { email, emailKey: patch.email ?? "A@gmail.com" } },
      } });
  });
it.each([{ iss: "other" }, { aud: "other" }, { aud: ["client", "other"] }, { azp: "wrong" },
  { exp: now }, { iat: now + 1 }, { nbf: now + 1 }, { exp: now + 1.5 }, { nonce: "x" }, { sub: " " },
  { email_verified: "true" }, { email_verified: false }, { email: "a@@gmail.com" },
  { email: "a@gmail.com.evil" }, { email: "a@notgmail.com" },
  ...[undefined, "", " ", false, [], "a/b"].map(hd => ({ email: "a@third.org", hd }))])(
  "rejects before any binding lookup %j", async patch => {
    expect(await run(patch)).toEqual({ calls: [...order, "terminate"],
      result: { status: "terminated", code: "AUTH_FLOW_INVALID" } });
  });
it.each(["signature", "kid", "alg", "grant", "timeout", "lost", "missing", "conflict", "keys", "unknown"])(
  "classifies %s without retry or reflection", async mode => {
    const outcome = await run({}, mode);
    if (mode === "unknown") {
      expect(outcome).toEqual({ calls: order.slice(0, 2), result: { status: "unknown", code: "SERVICE_UNAVAILABLE" } });
      return;
    }
    const keys = ["signature", "kid", "keys"].includes(mode);
    expect(outcome).toEqual({ calls: [...order.slice(0, keys ? 4 : 3), "terminate"], result: { status: "terminated",
      code: ["timeout", "lost", "missing", "conflict", "keys"].includes(mode) ? "AUTH_PROVIDER_UNAVAILABLE" : "AUTH_FLOW_INVALID" } });
  });
it("pins authorization and S256 to the committed start", async () => {
  for (const patch of [{ authorizationOrigin: "https://other.invalid" }, { tokenEndpoint: "http://unsafe.invalid" },
    { clientSecret: "" }, { keysEndpoint: "https://keys.invalid/?url" }, { timeoutMs: 0 }]) {
    expect(() => new GoogleOidc({ ...settings, ...patch }, vi.fn())).toThrow("Invalid Google settings");
  }
  let verifier = "";
  const app = new StudentGoogleProvider({ async reserveGoogleSource() { return { status: "committed" }; } },
    { async execute(c) {
      if (c.kind !== "start") throw new Error();
      verifier = c.verifier;
      return { status: "committed", kind: "start" };
    } }, new GoogleOidc(settings, vi.fn()), { execute: vi.fn() });
  const result = await app.start(browser);
  if (result.status !== "started") throw new Error();
  const url = new URL(result.authorizationUrl);
  expect(url.origin + url.pathname).toBe(settings.authorizationEndpoint);
  expect(Object.fromEntries(url.searchParams)).toEqual({ response_type: "code", client_id: "client",
    scope: "openid email", redirect_uri: settings.redirectUri, state: expect.stringMatching(/^.{43}$/),
    nonce: expect.stringMatching(/^.{43}$/), code_challenge_method: "S256",
    code_challenge: await createStudentPkceChallenge(verifier) });
});
