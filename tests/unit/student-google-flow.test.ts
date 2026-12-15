import { expect, it, vi } from "vitest";
import { StudentGoogleFlow, type GoogleCommand } from "../../src/application/student-google-flow";
import { createStudentPkceChallenge, hashStudentAuthToken, isCanonicalToken } from "../../src/application/student-auth-primitives";
import { D1StudentGoogleStore } from "../../src/infrastructure/d1-student-google-flow";

const uri = "https://example.org/api/auth/student/google/callback";
const browser = { platformIp: "192.0.2.1", preauthHash: "a".repeat(64) };
const token = "A".repeat(43);
const accepted = { reserveGoogleSource: async () => ({ status: "committed" as const }) };
const unknown = { status: "unknown", code: "SERVICE_UNAVAILABLE" };
const unavailable = { status: "not-started", code: "SERVICE_UNAVAILABLE" };

it("uses three independent 32 byte draws and passes only the required secrets to storage", async () => {
  const order: string[] = [];
  const commands: GoogleCommand[] = [];
  const service = new StudentGoogleFlow({
    async reserveGoogleSource(ip) {
      expect(ip).toBe(browser.platformIp);
      order.push("reserve");
      return { status: "committed" };
    },
  }, {
    async execute(c) {
      order.push(c.kind);
      commands.push(c);
      return { status: "committed", kind: c.kind === "start" ? "start" : "error" };
    },
  }, uri);
  const draw = vi.spyOn(crypto, "getRandomValues");
  try {
    const result = await service.start(browser, token);
    expect(draw.mock.calls.map(([bytes]) => bytes?.byteLength)).toEqual([32, 32, 32]);
    const command = commands[0];
    if (command.kind !== "start" || result.status !== "committed" || result.kind !== "start") throw new Error();
    const tokens = [result.state, result.nonce, command.verifier];
    expect(tokens.every(isCanonicalToken)).toBe(true);
    expect(new Set(tokens).size).toBe(3);
    expect(command).toEqual({ kind: "start", id: expect.any(String), redirectUri: uri, preauthHash: browser.preauthHash,
      stateHash: await hashStudentAuthToken(result.state), nonceHash: await hashStudentAuthToken(result.nonce),
      verifier: command.verifier, invitationHash: await hashStudentAuthToken(token) });
    expect(result).toEqual({ kind: "start", status: "committed", redirectUri: uri, state: result.state,
      nonce: result.nonce, challenge: await createStudentPkceChallenge(command.verifier) });
    expect(await service.callback(browser, "error", result.state)).toEqual({ status: "committed", kind: "error" });
    expect(commands[1]).toEqual({ kind: "error", redirectUri: uri, preauthHash: browser.preauthHash,
      stateHash: command.stateHash });
    expect(order).toEqual(["reserve", "start", "reserve", "error"]);
  } finally { draw.mockRestore(); }
});

it.each(["limited", "not-started", "rolled-back", "unknown", "throw"] as const)(
  "stops all three operations on %s source reservation", async status => {
    const reserveGoogleSource = vi.fn(async () => {
      if (status === "throw") throw new Error(token);
      return status === "limited" ? { status, retryAfter: 17 } : { status };
    });
    const execute = vi.fn();
    const service = new StudentGoogleFlow({ reserveGoogleSource }, { execute }, uri);
    const expected = status === "limited" ? { status, retryAfter: 17 } :
      { status: status === "throw" ? "unknown" : status, code: "SERVICE_UNAVAILABLE" };
    expect(await service.start(browser)).toEqual(expected);
    expect(await service.callback(browser, "code", token)).toEqual(expected);
    expect(await service.callback(browser, "error", token)).toEqual(expected);
    expect(reserveGoogleSource.mock.calls).toEqual(Array(3).fill([browser.platformIp]));
    expect(execute).not.toHaveBeenCalled();
  });

it("fails closed on configuration and noncanonical state", async () => {
  const execute = vi.fn();
  for (const value of ["", uri.replace("https:", "http:"), uri + "?x", uri + "/"]) {
    expect(await new StudentGoogleFlow(accepted, { execute }, value).start(browser)).toEqual(unavailable);
  }
  expect(await new StudentGoogleFlow(accepted, { execute }, uri).callback(browser, "code", "A".repeat(42) + "B"))
    .toEqual({ status: "not-started", code: "AUTH_FLOW_INVALID" });
  expect(execute).not.toHaveBeenCalled();
});

it.each(["prepare", "bind", "read", "reject", "missing", "bad-ok", "other-id", "failed", "extra", "error"])(
  "does not leak start material or retry after %s", async mode => {
    let calls = 0;
    const store = new D1StudentGoogleStore({ withSession() {
      return {
        prepare(query) {
          const write = query.startsWith("INSERT");
          if (write && mode === "prepare") throw new Error(token);
          return { bind(...args: unknown[]) {
            if (write && mode === "bind") throw new Error(token);
            return Object.assign(this, { args });
          }, async all() {
            return { success: mode !== "read", results: [{ active: 1, selected: null, collision: 0 }] };
          } };
        },
        async batch(plan) {
          calls++;
          if (mode === "reject") throw new Error("CHECK " + token);
          const id = (plan[0] as unknown as { args: string[] }).args[0];
          const receipt = { id: mode === "other-id" ? "other" : id, ok: mode === "bad-ok" ? "1" : 1 };
          const response = plan.map((_, i) => ({
            success: mode !== "failed", error: mode === "error" ? token : undefined,
            results: i === plan.length - 2 || mode === "extra" ? [receipt] : [],
          }));
          return mode === "missing" ? response.slice(0, -1) : response;
        },
      };
    } });
    const before = ["prepare", "bind", "read"].includes(mode);
    expect(await new StudentGoogleFlow(accepted, store, uri).start(browser)).toEqual(before ? unavailable : unknown);
    expect(calls).toBe(before ? 0 : 1);
  });

it("keeps crypto failures and incomplete exchange results private", async () => {
  const execute = vi.fn().mockResolvedValue({ status: "committed", kind: "code", id: "id",
    redirectUri: uri, verifier: token, nonceHash: "bad" });
  const reserveGoogleSource = vi.fn(accepted.reserveGoogleSource);
  const app = new StudentGoogleFlow({ reserveGoogleSource }, { execute }, uri);
  const draw = vi.spyOn(crypto, "getRandomValues").mockImplementation(() => { throw new Error(token); });
  try {
    expect(await app.start(browser)).toEqual(unavailable);
    expect(execute).not.toHaveBeenCalled();
  } finally { draw.mockRestore(); }
  expect(await app.callback(browser, "code", token)).toEqual(unknown);
  expect(execute).toHaveBeenCalledTimes(1);
  expect(reserveGoogleSource).toHaveBeenCalledTimes(2);
});
