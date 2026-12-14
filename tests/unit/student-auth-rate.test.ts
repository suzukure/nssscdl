import { expect, it, vi } from "vitest";
import { initialStudentAuthLimits as defaults } from "../../src/application/student-auth-rate";
import { D1StudentSourceRate, prepareMagicDestination } from "../../src/infrastructure/d1-student-auth-rate";

const ip = "192.0.2.1";
const session = { prepare: vi.fn(() => { throw new Error(); }), batch: vi.fn() };
const db = { withSession: vi.fn(() => session) };

it("rejects invalid trusted inputs before preparing any operation", async () => {
  const source = new D1StudentSourceRate(db);
  for (const value of ["", " ", "not-an-ip", "127.1", "300.0.0.1", "192.0.2.1,192.0.2.2", ":::", "1.2.3.4\n"]) {
    expect(await source.reserveGoogleSource(value)).toEqual({ status: "not-started" });
  }
  expect(await prepareMagicDestination(session, "bad@domain/path")).toBeNull();
  expect(db.withSession).not.toHaveBeenCalled();
  expect(session.prepare).not.toHaveBeenCalled();
});

it("validates the entire internal configuration before use", async () => {
  for (const key of Object.keys(defaults)) {
    for (const value of [undefined, null, "1", 0, -1, 1.5, NaN, Infinity, 2 ** 53]) {
      const limits = { ...defaults, [key]: value };
      expect(await new D1StudentSourceRate(db, limits).reserveMagicSource(ip)).toEqual({ status: "not-started" });
      expect(await prepareMagicDestination(session, "a@example.org", limits)).toBeNull();
    }
  }
  expect(db.withSession).not.toHaveBeenCalled();
  expect(session.prepare).not.toHaveBeenCalled();
});

it.each(["prepare", "bind", "reject", "missing", "failed", "wrong-id", "contradiction", "range", "duplicate"])(
  "fails closed on %s without retry", async mode => {
    let calls = 0;
    const rate = new D1StudentSourceRate({ withSession() {
      return {
        prepare() {
          if (mode === "prepare") throw new Error(ip);
          return { bind(...values: unknown[]) {
            if (mode === "bind") throw new Error(ip);
            return Object.assign(this, { values });
          } };
        },
        async batch(plan) {
          calls++;
          if (mode === "reject") throw new Error(ip);
          const id = (plan[0] as unknown as { values: string[] }).values[0];
          const row = { id: mode === "wrong-id" ? "other" : id, captured_at: 100,
            retry_after: mode === "range" ? 61 : 0, saved: mode === "contradiction" || mode === "range" ? 0 : 1 };
          const results = plan.map((_, i) => ({
            success: mode !== "failed" || i !== 0,
            results: i === plan.length - 2 ? mode === "duplicate" ? [row, row] : [row] : [],
          }));
          return mode === "missing" ? results.slice(0, -1) : results;
        },
      };
    } });
    const started = mode !== "prepare" && mode !== "bind";
    expect(await rate.reserveGoogleSource(ip)).toEqual({ status: started ? "unknown" : "not-started" });
    expect(calls).toBe(Number(started));
  },
);
