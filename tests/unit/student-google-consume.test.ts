import { expect, it, vi } from "vitest";
import { StudentGoogleProvider, type GoogleConsumeCommand } from "../../src/application/student-google-provider";
import { hashStudentAuthToken } from "../../src/application/student-auth-primitives";
import { D1StudentGoogleConsumeStore } from "../../src/infrastructure/d1-student-google-consume";
import type { GoogleCommand, GoogleFailure } from "../../src/application/student-google-flow";

const state = "A".repeat(43);
const browser = { preauthHash: "a".repeat(64), platformIp: "192.0.2.1" };
const uri = "https://example.org/api/auth/student/google/callback";
const original = { claimedAt: 100, createdAt: 90, expiresAt: 690, invitationHash: null,
  browserCreatedAt: 20, browserExpiresAt: 1820 };
const unavailable = { status: "unknown", code: "SERVICE_UNAVAILABLE" } as const;
const cases = [
  ["not-started", "erased", "not-started", "AUTH_FLOW_INVALID"],
  ["rolled-back", "erased", "rolled-back", "AUTH_FLOW_INVALID"],
  ["rolled-back", "expired", "not-started", "AUTH_FLOW_INVALID"],
  ["not-started", "rollback", "rolled-back", "INTEGRITY_STATE_UNAVAILABLE"],
  ["rolled-back", "lost", "unknown", "SERVICE_UNAVAILABLE"],
  ["unknown", "unused", "unknown", "SERVICE_UNAVAILABLE"],
  ["throw", "unused", "unknown", "SERVICE_UNAVAILABLE"],
] as const;

it.each(cases)("classifies final %s and verifier erasure %s independently",
  async (outcome, erasure, status, code) => {
    const commands: GoogleCommand[] = [];
    const failure: GoogleFailure = outcome === "unknown" || outcome === "throw"
      ? unavailable : { status: outcome, code: "AUTH_FLOW_INVALID" };
    const execute = vi.fn(async () => {
      if (outcome === "throw") throw new Error("private code");
      return failure;
    });
    const exchange = vi.fn(async () => ({ identity: { issuer: "issuer", subject: "sub",
      verifiedEmail: { email: "a@gmail.com", emailKey: "a@gmail.com" }, extra: "discard" } }));
    const provider = new StudentGoogleProvider({ reserveGoogleSource: async () => ({ status: "committed" }) },
      { async execute(command) {
        commands.push(command);
        if (command.kind === "code") return { status: "committed", kind: "code", id: "flow",
          nonceHash: "b".repeat(64), verifier: state, redirectUri: uri, original };
        if (erasure === "erased") return { status: "committed", kind: "terminate" };
        if (erasure === "expired") return { status: "not-started", code: "AUTH_FLOW_INVALID" };
        if (erasure === "rollback") return { status: "rolled-back", code: "INTEGRITY_STATE_UNAVAILABLE" };
        throw new Error("private verifier");
      } },
      { redirectUri: uri, authorization: () => "", exchange }, { execute });
    const knownFailure = erasure !== "unused";
    expect(await provider.callback(browser, state, "private code")).toEqual({
      status, code, ...(knownFailure ? { consumeFailure: failure } : {}),
    });
    expect(exchange).toHaveBeenCalledTimes(1);
    expect(execute).toHaveBeenCalledTimes(1);
    expect(execute).toHaveBeenCalledWith(expect.objectContaining({
      identity: { issuer: "issuer", subject: "sub", verifiedEmail: { email: "a@gmail.com", emailKey: "a@gmail.com" } },
    }));
    expect(commands.map(c => c.kind)).toEqual(knownFailure ? ["code", "terminate"] : ["code"]);
    if (knownFailure) expect(commands[1]).toEqual({ ...commands[0], kind: "terminate", id: "flow",
      nonceHash: "b".repeat(64), verifier: state, original });
  });

it.each(["login", "wrong login", "wrong proof"] as const)("returns a token only with a matching %s receipt", async kind => {
  const claim = vi.fn(async (command: GoogleCommand) => {
    if (command.kind !== "code") throw new Error("unexpected termination");
    return { status: "committed", kind: "code", id: "flow", nonceHash: "b".repeat(64),
      verifier: state, redirectUri: uri, original } as const;
  });
  const execute = vi.fn(async (command: GoogleConsumeCommand) => {
    if (kind === "wrong proof") return {
      status: "committed", kind: "proof", sourceId: "another", createdAt: 100, expiresAt: 690,
    } as const;
    return { status: "committed", kind: "login", sessionId: command.sessionId, createdAt: 100,
      sessionHash: kind === "login" ? command.sessionHash : command.claim.stateHash, expiresAt: 2592100 } as const;
  });
  const provider = new StudentGoogleProvider({ reserveGoogleSource: async () => ({ status: "committed" }) },
    { execute: claim }, { redirectUri: uri, authorization: () => "", exchange: async () => ({
      identity: { issuer: "issuer", subject: "sub", verifiedEmail: { email: "a@gmail.com", emailKey: "a@gmail.com" } },
    }) }, { execute });
  const result = await provider.callback(browser, state, "private code");
  expect(claim).toHaveBeenCalledTimes(1);
  expect(execute).toHaveBeenCalledTimes(1);
  if (kind === "login") {
    expect(result).toEqual({ status: "committed", kind: "login", token: expect.any(String), expiresAt: 2592100 });
    if (result.status !== "committed" || result.kind !== "login") throw new Error("login missing");
    expect(await hashStudentAuthToken(result.token)).toBe(execute.mock.calls[0][0].sessionHash);
    expect(result.token).not.toBe(state);
  } else {
    expect(result).toEqual(unavailable);
  }
});

const account = ["account", "student", "s", "active", null, "active"];
const matching = ["other", "student", "other-student", "active", null, "active",
  "other-student", "a@GMAIL.COM", "a@gmail.com", 1];
const candidates = [
  ["binding priority", "account", account, matching, ["session"]],
  ["email link", null, null, matching, ["binding", "session"]],
  ["no candidates", null, null, null, ["proof"]],
  ["missing bound account", "account", null, matching, "INTEGRITY_STATE_UNAVAILABLE"],
  ["suspended binding", "account", ["account", "student", "s", "active", null, "suspended"], matching, "AUTH_FLOW_INVALID"],
  ["deleted contact", null, null, [...matching.slice(0, 3), "deleted", 1, ...matching.slice(5)], "AUTH_FLOW_INVALID"],
  ["non-Student role", "account", ["account", "admin", ...account.slice(2)], null, "INTEGRITY_STATE_UNAVAILABLE"],
  ["unverified contact", null, null, [...matching.slice(0, -1), null], "INTEGRITY_STATE_UNAVAILABLE"],
] as const;

it.each(candidates)("plans only the authorized branch for %s", async (_, binding, bound, contact, expected) => {
  const inserts: string[] = [];
  let batches = 0;
  const store = new D1StudentGoogleConsumeStore({ withSession(constraint) {
    expect(constraint).toBe("first-primary");
    return {
      prepare(query) {
        const statement = {
          bind() { return statement; },
          async all() {
            if (query.includes("f.*")) return { success: true, results: [{
              active: 1, id: "flow", claimed_at: 100, nonce_hash: "b".repeat(64), code_verifier: state,
              redirect_uri: uri, created_at: 90, expires_at: 690, invitation_hash: null,
              browser_created: 20, browser_expires: 1820,
            }] };
            if (query.includes("b.account_id AS binding")) return { success: true, results: [{
              binding, account: bound && JSON.stringify(bound), contact: contact && JSON.stringify(contact),
            }] };
            throw new Error("unexpected read");
          },
        };
        if (query.startsWith("INSERT INTO student_google_bindings")) inserts.push("binding");
        if (query.startsWith("INSERT INTO student_sessions")) inserts.push("session");
        if (query.startsWith("INSERT INTO student_registration_proofs")) inserts.push("proof");
        return statement;
      },
      async batch() {
        batches++;
        return [];
      },
    };
  } });
  const result = await store.execute({ preauthHash: browser.preauthHash, oldSession: null,
    claim: { kind: "terminate", id: "flow", preauthHash: browser.preauthHash, stateHash: "c".repeat(64),
      nonceHash: "b".repeat(64), verifier: state, redirectUri: uri, original },
    identity: { issuer: "issuer", subject: "sub", verifiedEmail: { email: "a@gmail.com", emailKey: "a@gmail.com" } },
    sessionId: "s1", sessionHash: "e".repeat(64),
  });
  if (typeof expected === "string") {
    expect(result).toEqual({ status: "not-started", code: expected });
    expect([inserts, batches]).toEqual([[], 0]);
  } else {
    expect(result).toEqual(unavailable);
    expect([inserts, batches]).toEqual([expected, 1]);
  }
});
