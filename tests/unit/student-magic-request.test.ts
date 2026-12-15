import { expect, it, vi } from "vitest";
import { hashStudentAuthToken, isCanonicalToken } from "../../src/application/student-auth-primitives";
import type { StudentRateOutcome } from "../../src/application/student-auth-rate";
import { StudentMagicRequest, type MagicCommand, type MagicResult } from "../../src/application/student-magic-request";

const browser = { platformIp: "192.0.2.1", preauthHash: "b".repeat(64) };
const input = { email: " User+Tag@BÜCHER.Example ", turnstileToken: "provider-input",
  invitationToken: "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8" };
const address = "User+Tag@xn--bcher-kva.example";
const unknown = { status: "unknown", code: "SERVICE_UNAVAILABLE" };
function fixture() {
  const reserveMagicSource = vi.fn(async (): Promise<StudentRateOutcome> => ({ status: "committed" }));
  const verify = vi.fn(async (): Promise<"verified" | "unavailable" | "rejected"> => "verified");
  const execute = vi.fn(async ({ tokenHash }: MagicCommand): Promise<MagicResult> =>
    ({ status: "committed", tokenHash, email: address }));
  const app = new StudentMagicRequest({ reserveMagicSource }, { verify }, { execute });
  return { app, reserveMagicSource, verify, execute };
}

it("binds independent tokens to the normalized destination in source, verification, save order", async () => {
  const f = fixture();
  const tokens = new Set<string>();
  for (let i = 0; i < 2; i++) {
    const result = await f.app.request(browser, input);
    if (result.status !== "committed") throw new Error("missing delivery");
    expect(result.email).toBe(address);
    expect(isCanonicalToken(result.token)).toBe(true);
    expect(result.token).not.toBe(input.invitationToken);
    tokens.add(result.token);
    expect(f.execute.mock.calls[i][0]).toEqual({
      email: input.email.trim(), emailKey: address, preauthHash: browser.preauthHash,
      invitationHash: "ea866a757e4c38babfa8127cbe9a409d3e1f93a00ff1488ff735fcf917afffd0",
      tokenHash: await hashStudentAuthToken(result.token),
    });
    expect(f.reserveMagicSource.mock.invocationCallOrder[i]).toBeLessThan(f.verify.mock.invocationCallOrder[i]);
    expect(f.verify.mock.invocationCallOrder[i]).toBeLessThan(f.execute.mock.invocationCallOrder[i]);
  }
  expect(tokens.size).toBe(2);
  expect(f.reserveMagicSource).toHaveBeenCalledWith(browser.platformIp);
  expect(f.verify).toHaveBeenCalledWith(input.turnstileToken, browser.platformIp);
});

it("rejects invalid addresses before source reservation", async () => {
  const f = fixture();
  expect(await f.app.request(browser, { ...input, email: "x@127.1" }))
    .toEqual({ status: "not-started", code: "INVALID_REQUEST" });
  expect(f.reserveMagicSource).not.toHaveBeenCalled();
});

it.each(["limited", "not-started", "rolled-back", "unknown", "lost"] as const)(
  "stops on source %s", async status => {
    const f = fixture();
    if (status === "lost") f.reserveMagicSource.mockRejectedValue(new Error(input.email));
    else f.reserveMagicSource.mockResolvedValue(status === "limited" ? { status, retryAfter: 12 } : { status });
    expect(await f.app.request(browser, input)).toEqual(status === "limited"
      ? { status, code: "AUTH_RATE_LIMITED", retryAfter: 12 }
      : { status: status === "lost" ? "unknown" : status, code: "SERVICE_UNAVAILABLE" });
    expect(f.reserveMagicSource).toHaveBeenCalledTimes(1);
    expect(f.verify).not.toHaveBeenCalled();
    expect(f.execute).not.toHaveBeenCalled();
  });

it.each(["rejected", "unavailable", "lost"] as const)("stops on Turnstile %s", async verdict => {
  const f = fixture();
  if (verdict === "lost") f.verify.mockRejectedValue(new Error(input.turnstileToken));
  else f.verify.mockResolvedValue(verdict);
  expect(await f.app.request(browser, input)).toEqual(verdict === "lost" ? unknown :
    { status: "not-started", code: verdict === "rejected" ? "AUTH_CHALLENGE_REJECTED" : "SERVICE_UNAVAILABLE" });
  expect(f.reserveMagicSource).toHaveBeenCalledTimes(1);
  expect(f.verify).toHaveBeenCalledTimes(1);
  expect(f.execute).not.toHaveBeenCalled();
});

it.each(["lost", "hash", "address", "suppressed", "rolled-back", "not-started", "unknown"] as const)(
  "returns no materials and never retries destination %s", async mode => {
    const f = fixture();
    const expected = mode === "suppressed" ? { status: mode } as const :
      mode === "rolled-back" || mode === "not-started" ? { status: mode, code: "SERVICE_UNAVAILABLE" } as const :
        { status: "unknown", code: "SERVICE_UNAVAILABLE" } as const;
    f.execute.mockImplementation(async c => {
      if (mode === "lost") throw new Error(c.email);
      if (mode === "hash" || mode === "address") return { status: "committed",
        tokenHash: mode === "hash" ? "wrong" : c.tokenHash, email: mode === "address" ? "other@example.org" : address };
      return expected;
    });
    expect(await f.app.request(browser, { ...input, invitationToken: "bad" })).toEqual(expected);
    expect(f.execute.mock.calls[0][0].invitationHash).toBeNull();
    for (const call of [f.reserveMagicSource, f.verify, f.execute]) expect(call).toHaveBeenCalledTimes(1);
  });
