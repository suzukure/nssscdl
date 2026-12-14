import { expect, it, vi } from "vitest";
import { constantTimeEqual } from "../../src/http/student-session-csrf";
import { studentCookie } from "../../src/infrastructure/student-session-cookie";
import { D1StudentPreauthStore } from "../../src/infrastructure/d1-student-preauth";

const name = "__Host-student_preauth";
const pre = name + "=AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8";
const get = (cookie: string) => new Request("https://nssscdl.test", { headers: { cookie } });

it.each([
  ["", "absent"], [name, "invalid"], [name + "=", "invalid"], [pre, "valid"],
  [pre + "=", "invalid"], [pre.slice(0, -1) + "9", "invalid"], [pre + "; " + name, "duplicate"],
] as const)("canonical Cookie parsing case %#", (cookie, status) => {
  expect(studentCookie(get(cookie), name).status).toBe(status);
});

it("examines every character even on first mismatch", () => {
  const read = vi.spyOn(String.prototype, "charCodeAt");
  let calls;
  let equal;
  try {
    equal = constantTimeEqual("A".repeat(43), "B" + "A".repeat(42));
    calls = read.mock.calls.map(([index]) => index);
  } finally { read.mockRestore(); }
  expect(equal).toBe(false);
  expect(calls).toEqual(Array.from({ length: 86 }, (_, i) => Math.floor(i / 2)));
});

it.each([
  [false, [], "SERVICE_UNAVAILABLE"],
  [true, null, "SERVICE_UNAVAILABLE"],
  [true, [{}], "INTEGRITY_STATE_UNAVAILABLE"],
  [true, [{ created_at: 0, expires_at: 1801, evaluated_at: 1 }], "INTEGRITY_STATE_UNAVAILABLE"],
  [true, [{ created_at: 0, expires_at: 1800, evaluated_at: null }], "INTEGRITY_STATE_UNAVAILABLE"],
] as const)("indeterminate lookup is never absence case %#", async (success, results, code) => {
  const batch = vi.fn();
  const statement = {
    bind() { return this; },
    async all<T>() { return { success, results: results as unknown as T[] }; },
  };
  const store = new D1StudentPreauthStore({ withSession: () => ({ prepare: () => statement, batch }) });
  await expect(store.active("a".repeat(64))).rejects.toMatchObject({ code });
  expect(batch).not.toHaveBeenCalled();
});
