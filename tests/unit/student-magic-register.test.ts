import { afterEach, expect, it, vi } from "vitest";
import { StudentMagicRegister, type MagicRegisterCommand } from "../../src/application/student-magic-register";
import { ConfirmedMagicRegisterRollback, D1StudentMagicRegisterStore } from "../../src/infrastructure/d1-student-magic-register";
import { hashToken } from "../integration/student-session-fixture";

const token = "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8";
const context = { preauthHash: "a".repeat(64) };
const unavailable = { status: "not-started", code: "SERVICE_UNAVAILABLE" } as const;
const unknown = { status: "unknown", code: "SERVICE_UNAVAILABLE" } as const;
afterEach(() => { vi.restoreAllMocks(); });

it("snapshots only the verified current Browser and hashes the canonical ASCII bearer", async () => {
  const execute = vi.fn(async (c: MagicRegisterCommand) => ({ ...c, status: "committed" } as const));
  const input = { ...context, accountId: "forged", actor: "admin", proof: token, providerSuccess: true };
  const pending = new StudentMagicRegister({ execute }).consume(input, token);
  input.preauthHash = "b".repeat(64);
  expect(await pending).toEqual({ status: "committed" });
  expect(execute.mock.calls).toEqual([[{ ...context, challengeHash: await hashToken(token) }]]);
});

it.each(["", token + "=", token.slice(0, -1) + "9", " " + token, "x".repeat(64)])(
  "rejects malformed bearer before executing", async value => {
    const execute = vi.fn();
    expect(await new StudentMagicRegister({ execute }).consume(context, value)).toEqual({
      status: "not-started", code: "AUTH_FLOW_INVALID",
    });
    expect(execute).not.toHaveBeenCalled();
  });

it("does not execute with invalid context or digest failure", async () => {
  const execute = vi.fn();
  const app = new StudentMagicRegister({ execute });
  expect(await app.consume({ preauthHash: token }, token)).toEqual(unavailable);
  vi.spyOn(crypto.subtle, "digest").mockRejectedValue(new Error("private"));
  expect(await app.consume(context, token)).toEqual(unavailable);
  expect(execute).not.toHaveBeenCalled();
});

it.each(["exception", "challengeHash", "preauthHash", "extra"])("withholds success on %s", async fault => {
  const execute = vi.fn(async (c: MagicRegisterCommand) => {
    if (fault === "exception") throw new Error("private");
    return { ...c, status: "committed", [fault]: "wrong" } as const;
  });
  expect(await new StudentMagicRegister({ execute }).consume(context, token)).toEqual(unknown);
  expect(execute).toHaveBeenCalledTimes(1);
});

it.each(["prepare", "bind", "uuid", "lost", "missing", "confirmed", "read failure", "constraint"])(
  "limits Primary reinspection to confirmed rollback (%s)", async fault => {
    const email = "student@example.org";
    const row = {
      browser_created: 1, browser_expires: 1801, evaluated_at: 100, token_hash: await hashToken(token),
      purpose: "student_magic_register", account_id: null, email, email_key: email, invitation_hash: null,
      created_at: 1, expires_at: 901, consumed_at: null, superseded_at: null,
    };
    const confirmed = ["confirmed", "read failure", "constraint"].includes(fault);
    const early = ["prepare", "bind", "uuid"].includes(fault);
    if (fault === "uuid") vi.spyOn(crypto, "randomUUID").mockImplementation(() => { throw new Error("private"); });
    let reads = 0;
    const all = async () => {
      reads++;
      if (reads === 2 && fault === "read failure") throw new Error("private");
      return { success: true, results: [{ ...row, consumed_at: reads === 2 && fault === "confirmed" ? 100 : null }] };
    };
    const batch = vi.fn(async () => {
      if (confirmed) throw new ConfirmedMagicRegisterRollback();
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
    const app = new StudentMagicRegister(new D1StudentMagicRegisterStore({ withSession }));
    expect(await app.consume(context, token)).toEqual(early ? unavailable : !confirmed ? unknown : {
      status: "rolled-back", code: fault === "read failure" ? "SERVICE_UNAVAILABLE" :
        fault === "constraint" ? "INTEGRITY_STATE_UNAVAILABLE" : "AUTH_FLOW_INVALID",
    });
    expect(batch).toHaveBeenCalledTimes(early ? 0 : 1);
    expect(reads).toBe(confirmed ? 2 : 1);
    expect(withSession.mock.calls).toEqual(confirmed ? [["first-primary"], ["first-primary"]] : [["first-primary"]]);
  });
