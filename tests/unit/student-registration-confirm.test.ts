import { expect, it, vi } from "vitest";
import { hashStudentAuthToken } from "../../src/application/student-auth-primitives";
import { StudentRegistrationConfirm, type RegistrationCommand } from "../../src/application/student-registration-confirm";

const context = { preauthHash: "a".repeat(64), oldSession: { id: "old", tokenHash: "b".repeat(64) } };
const unknown = { status: "unknown", code: "SERVICE_UNAVAILABLE" };

function committed(command: RegistrationCommand) {
  return { status: "committed" as const, sessionId: command.sessionId, sessionHash: command.sessionHash,
    createdAt: 100, expiresAt: 2592100 };
}

it.each([" A ", " 生徒 ", "𠮷".repeat(100)])("accepts and forwards only the normalized name and Server context", async name => {
  const execute = vi.fn(async (command: RegistrationCommand) => committed(command));
  const result = await new StudentRegistrationConfirm({ execute }).confirm(context, name);
  if (result.status !== "committed") throw new Error("missing success");
  expect(execute).toHaveBeenCalledExactlyOnceWith({ ...context, name: name.trim(),
    sessionId: expect.any(String), sessionHash: await hashStudentAuthToken(result.token) });
  expect(result).toEqual({ status: "committed", token: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/), expiresAt: 2592100 });
});

it.each(["", "  ", "𠮷".repeat(101), "a\u007fb", "\tName", "a\u0000", { name: "Student", role: "admin" }])(
  "rejects invalid wire name %j before the Port", async name => {
    const execute = vi.fn();
    expect(await new StudentRegistrationConfirm({ execute }).confirm(context, name))
      .toEqual({ status: "not-started", code: "INVALID_REQUEST" });
    expect(execute).not.toHaveBeenCalled();
  });

it.each([{ ...context, preauthHash: "invalid" }, { ...context, oldSession: { id: "", tokenHash: "b".repeat(64) } }])(
  "rejects malformed internal Browser context before the Port", async invalid => {
    const execute = vi.fn();
    expect(await new StudentRegistrationConfirm({ execute }).confirm(invalid, "Student"))
      .toEqual({ status: "not-started", code: "SERVICE_UNAVAILABLE" });
    expect(execute).not.toHaveBeenCalled();
  });

it.each(["wrong hash", "wrong id", "wrong expiry", "extra material", "throw", "rollback"] as const)(
  "returns only classified failure after %s with one Port call", async failure => {
    const rollback = { status: "rolled-back", code: "AUTH_FLOW_INVALID" } as const;
    const execute = vi.fn(async (command: RegistrationCommand) => {
      const ok = committed(command);
      switch (failure) {
        case "wrong hash": return { ...ok, sessionHash: context.preauthHash };
        case "wrong id": return { ...ok, sessionId: context.oldSession.id };
        case "wrong expiry": return { ...ok, expiresAt: ok.expiresAt + 1 };
        case "extra material": return { ...ok, extra: true };
        case "throw": throw new Error("unconfirmed");
        case "rollback": return rollback;
      }
    });
    expect(await new StudentRegistrationConfirm({ execute }).confirm(context, "Student"))
      .toEqual(failure === "rollback" ? rollback : unknown);
    expect(execute).toHaveBeenCalledTimes(1);
  });
