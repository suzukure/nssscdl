import { afterEach, expect, it, vi } from "vitest";
import { StudentMagicLogin, type MagicLoginCommand, type MagicLoginFailure } from "../../src/application/student-magic-login";
import { isCanonicalToken } from "../../src/application/student-auth-primitives";
import { ConfirmedMagicLoginRollback, D1StudentMagicLoginStore } from "../../src/infrastructure/d1-student-magic-login";
import { hashToken } from "../integration/student-session-fixture";

const token = "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8";
const context = { preauthHash: "a".repeat(64), oldSession: { id: "previous", tokenHash: "b".repeat(64) } };
const unavailable = { status: "not-started", code: "SERVICE_UNAVAILABLE" } as const;
const unknown = { status: "unknown", code: "SERVICE_UNAVAILABLE" } as const;
const commit = ({ sessionId, sessionHash }: MagicLoginCommand) =>
  ({ status: "committed", sessionId, sessionHash, createdAt: 100, expiresAt: 2592100 } as const);
afterEach(() => { vi.restoreAllMocks(); });

it("passes only Server fields and canonical ASCII digests, returning a fresh bearer per confirmed issuance", async () => {
  const execute = vi.fn(async (c: MagicLoginCommand) => commit(c));
  const app = new StudentMagicLogin({ execute });
  const untrusted = { ...context, accountId: "forged", studentId: "other", role: "admin", providerSuccess: true,
    sessionId: "supplied", now: 12, oldSession: { ...context.oldSession, raw: token } };
  const tokens = new Set<string>();
  for (let i = 0; i < 2; i++) {
    const result = await app.consume(untrusted, token);
    if (result.status !== "committed") throw new Error("no issuance");
    expect(Object.keys(result).sort()).toEqual(["expiresAt", "status", "token"]);
    expect(result.expiresAt).toBe(2592100);
    expect(isCanonicalToken(result.token) && result.token !== token).toBe(true);
    tokens.add(result.token);
    expect(execute.mock.calls[i][0]).toEqual({ ...context, challengeHash: await hashToken(token),
      sessionHash: await hashToken(result.token), sessionId: expect.stringMatching(/^[0-9a-f-]{36}$/) });
  }
  expect(tokens.size).toBe(2);
  expect(execute.mock.calls[0][0].sessionId).not.toBe(execute.mock.calls[1][0].sessionId);
});

it.each(["", token + "=", token.slice(0, -1) + "9", " " + token, "x".repeat(64)])(
  "rejects malformed bearer before executing", async value => {
    const execute = vi.fn();
    expect(await new StudentMagicLogin({ execute }).consume(context, value)).toEqual({
      status: "not-started", code: "AUTH_FLOW_INVALID",
    });
    expect(execute).not.toHaveBeenCalled();
  });

it.each([{ ...context, preauthHash: token }, { ...context, oldSession: { id: "", tokenHash: context.preauthHash } },
  { ...context, oldSession: { id: "id", tokenHash: token } }])("requires validated Server inputs", async input => {
  const execute = vi.fn();
  expect(await new StudentMagicLogin({ execute }).consume(input, token)).toEqual(unavailable);
  expect(execute).not.toHaveBeenCalled();
});

it.each(["random", "digest", "uuid", "reuse"])("does not execute on crypto failure (%s)", async kind => {
  const execute = vi.fn();
  const fail = () => { throw new Error("private"); };
  if (kind === "random") vi.spyOn(crypto, "getRandomValues").mockImplementation(fail);
  if (kind === "digest") vi.spyOn(crypto.subtle, "digest").mockImplementation(fail);
  if (kind === "uuid") vi.spyOn(crypto, "randomUUID").mockImplementation(fail);
  const input = kind === "reuse" ? "A".repeat(43) : token;
  if (kind === "reuse") vi.spyOn(crypto, "getRandomValues").mockReturnValue(new Uint8Array(32));
  expect(await new StudentMagicLogin({ execute }).consume(context, input)).toEqual(unavailable);
  expect(execute).not.toHaveBeenCalled();
});

it.each([unavailable, unknown, { status: "rolled-back", code: "AUTH_FLOW_INVALID" },
  { status: "rolled-back", code: "INTEGRITY_STATE_UNAVAILABLE" }] as const)(
  "returns only failure classification, once", async failure => {
    const execute = vi.fn(async (): Promise<MagicLoginFailure> => ({ ...failure }));
    expect(await new StudentMagicLogin({ execute }).consume(context, token)).toEqual(failure);
    expect(execute).toHaveBeenCalledTimes(1);
  });

it.each(["exception", "sessionId", "sessionHash", "expiresAt", "createdAt", "extra", "ambiguous"])(
  "withholds all material on %s without retry", async fault => {
    const execute = vi.fn(async (c: MagicLoginCommand) => {
      if (fault === "exception") throw new Error("private");
      if (fault === "ambiguous") return { status: "unknown", code: "AUTH_FLOW_INVALID" } as const;
      return { ...commit(c), [fault]: "wrong" };
    });
    expect(await new StudentMagicLogin({ execute }).consume(context, token)).toEqual(unknown);
    expect(execute).toHaveBeenCalledTimes(1);
  });

it.each(["prepare", "bind", "lost", "missing", "confirmed", "read failure", "constraint"])(
  "limits Primary reinspection to confirmed rollback (%s)", async fault => {
    const email = "student@example.org";
    const row = {
      active: 1, evaluated_at: 100, token_hash: await hashToken(token), purpose: "student_magic_login",
      account_id: "account", email, email_key: email, created_at: 1, expires_at: 901, consumed_at: null,
      superseded_at: null, student_id: "student", role_scope: "student", lifecycle: "active", deleted_at: null,
      access_state: "active", contact_email: email, contact_key: email, verified_at: 1,
      retained: JSON.stringify(["student_magic_login", "account", email, email, null, 1, 901]),
    };
    const confirmed = ["confirmed", "read failure", "constraint"].includes(fault);
    const early = fault === "prepare" || fault === "bind";
    let reads = 0;
    const all = async () => {
      reads++;
      if (reads === 2 && fault === "read failure") throw new Error("private");
      return { success: true, results: [{ ...row, consumed_at: reads === 2 && fault === "confirmed" ? 100 : null }] };
    };
    const batch = vi.fn(async () => {
      if (confirmed) throw new ConfirmedMagicLoginRollback();
      if (fault === "lost") throw new Error("private");
      return [];
    });
    const withSession = vi.fn(() => ({
      prepare(q: string) {
        if (fault === "prepare" && reads) throw new Error("private");
        const statement = { all, bind() {
          if (fault === "bind" && q.startsWith("INSERT")) throw new Error("private");
          return statement;
        } };
        return statement;
      }, batch,
    }));
    const app = new StudentMagicLogin(new D1StudentMagicLoginStore({ withSession }));
    expect(await app.consume(context, token)).toEqual(early ? unavailable : !confirmed ? unknown : {
      status: "rolled-back", code: fault === "read failure" ? "SERVICE_UNAVAILABLE" :
        fault === "constraint" ? "INTEGRITY_STATE_UNAVAILABLE" : "AUTH_FLOW_INVALID",
    });
    expect(batch).toHaveBeenCalledTimes(early ? 0 : 1);
    expect(reads).toBe(confirmed ? 2 : 1);
    expect(withSession.mock.calls).toEqual(confirmed ? [["first-primary"], ["first-primary"]] : [["first-primary"]]);
  });
