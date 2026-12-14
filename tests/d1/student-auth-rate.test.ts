import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, beforeEach, expect, it, vi } from "vitest";
import { initialStudentAuthLimits as defaults } from "../../src/application/student-auth-rate";
import {
  ConfirmedStudentRateRollback, D1StudentSourceRate, prepareMagicDestination,
} from "../../src/infrastructure/d1-student-auth-rate";

const db = env.AUTH_DB;
const sql = (query: string) => db.prepare(query);
const ip = "2001:db8::1";
const email = "  User.Name+Tag@BÜCHER.Example  ";
const sourceHash = "c7a36027e1603e12dbb9c66b3b811a5df944d95b1401dd5fcd4834d1e5ab3d1b";
const destinationHash = "bcce61a1c788b7f9b19fc813c546322dad574a3ff05b94bbf87fa8ff6530e65a";
const clock = "CAST(strftime('%s','now') AS INTEGER)";
const T = 200000;
const rows = async (table: string) => (await sql(`SELECT * FROM ${table} ORDER BY rowid`).all()).results;
const snapshot = async () => ({
  events: await rows("student_auth_rate_events"), guards: await rows("command_guards"),
  effects: await rows("student_auth_preauth"), students: await rows("students"),
  reservations: await rows("student_reservations"), sessions: await rows("student_sessions"),
});

beforeAll(async () => {
  await applyD1Migrations(db, [...env.RESERVATION_MIGRATIONS, ...env.PROVIDER_MIGRATIONS, ...env.AUTH_FLOW_MIGRATIONS]);
  await sql("INSERT INTO students VALUES ('student','active',NULL)").run();
});

beforeEach(async () => {
  await db.batch([sql("DELETE FROM student_auth_rate_events"), sql("DELETE FROM student_auth_preauth")]);
});

const fixed = { withSession(constraint: "first-primary") {
  const session = db.withSession(constraint);
  return {
    prepare: (query: string) => session.prepare(query.replace(clock, String(T))),
    batch: session.batch.bind(session),
  };
} };

async function destination(action: "write" | "suppress" | "fail" | "tamper", address = email, limits = defaults,
  session = fixed.withSession("first-primary")) {
  const part = await prepareMagicDestination(session, address, limits);
  if (!part) throw new Error("unexpected preparation failure");
  // A disposable row stands in for a downstream write, with no real Challenge.
  const effect = session.prepare(`INSERT INTO student_auth_preauth
    SELECT ?,captured_at,captured_at+1800 FROM (${part.acceptedGuard}) WHERE ? = 1`)
    .bind("a".repeat(64), part.guardId, Number(action !== "suppress"));
  const extra = action === "fail" ? [effect] : action === "tamper" ? [
    session.prepare("UPDATE student_auth_rate_events SET accepted_at = accepted_at+1 WHERE id = ?").bind(part.guardId),
  ] : [];
  const command = part.compose(effect, ...extra);
  return command.outcome(await session.batch(command.plan));
}

async function seed(bucket: string, age: number, count = 1) {
  if (!count) return;
  await sql(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i < ?)
    INSERT INTO student_auth_rate_events SELECT ? || i,?,?,? FROM n`)
    .bind(count, age + ":", bucket, bucket === "magic_destination" ? destinationHash : sourceHash, T - age).run();
}

it.each([
  ["magic_source", 60, 20], ["magic_source", 3600, 100], ["google_source", 60, 30],
  ["magic_destination", 60, 1], ["magic_destination", 3600, 5], ["magic_destination", 86400, 10],
] as const)("counts %s in the open-left %i second window up to %i", async (bucket, seconds, limit) => {
  const source = new D1StudentSourceRate(fixed);
  const reserve = () => bucket === "magic_source" ? source.reserveMagicSource(ip) :
    bucket === "google_source" ? source.reserveGoogleSource(ip) : destination("suppress");
  await seed(bucket, -1);
  await seed(bucket, seconds);
  await seed(bucket, seconds - 1, limit - 1);
  const before = await snapshot();
  expect(await reserve()).toEqual({ status: "committed" });
  const full = await snapshot();
  expect(full).toEqual({ ...before, events: [...before.events, {
    id: expect.any(String), bucket, key_hash: bucket === "magic_destination" ? destinationHash : sourceHash, accepted_at: T,
  }] });
  // With the minute destination limit of one, the T event would mask longer windows.
  if (bucket === "magic_destination" && seconds > 60) {
    await sql("UPDATE student_auth_rate_events SET accepted_at = ? WHERE accepted_at = ?").bind(T - 60, T).run();
  }
  const prior = await snapshot();
  expect(await reserve()).toEqual({ status: "limited", retryAfter: limit === 1 ? 60 : 1 });
  expect(await snapshot()).toEqual(prior);
});

it.each([
  [59, "destinationMinute"], [3599, "destinationHour"], [86399, "destinationDay"],
] as const)("applies the configured destination limit just inside the window at age %i", async (age, key) => {
  await seed("magic_destination", age);
  const before = await snapshot();
  expect(await destination("write", email, { ...defaults, [key]: 1 })).toEqual({ status: "limited", retryAfter: 1 });
  expect(await snapshot()).toEqual(before);
});

it("serializes same-destination batches with D1 time", async () => {
  const results = await Promise.all([email, "User.Name+Tag@xn--bcher-kva.example"].map(address =>
    destination("write", address, defaults, db.withSession("first-primary"))));
  expect(results.map(r => r.status).sort()).toEqual(["committed", "limited"]);
  const state = await snapshot();
  expect(state.events).toHaveLength(1);
  expect(state.effects).toHaveLength(1);
  expect(state.events[0]).toMatchObject({ key_hash: destinationHash, accepted_at: state.effects[0].created_at });
  expect(state.guards).toEqual([]);
});

it("uses the later release across overfull windows after lowering limits", async () => {
  for (const age of [3599, 3500, 59, 40, 10]) await seed("magic_source", age);
  const config = { ...defaults, magicMinute: 2, magicHour: 4 };
  const before = await snapshot();
  // Newest two release in 20s, newest four in 100s.
  expect(await new D1StudentSourceRate(fixed, config).reserveMagicSource(ip))
    .toEqual({ status: "limited", retryAfter: 100 });
  expect(await new D1StudentSourceRate(fixed, { ...config, magicHour: 5 }).reserveMagicSource(ip))
    .toEqual({ status: "limited", retryAfter: 20 });
  expect(await snapshot()).toEqual(before);
});

it("shares normalized destinations, gates effects and keeps even a suppressed reservation", async () => {
  const config = { ...defaults, destinationMinute: 2 };
  expect(await destination("write", email, config)).toEqual({ status: "committed" });
  const first = await snapshot();
  expect(first.effects).toEqual([{ token_hash: "a".repeat(64), created_at: T, expires_at: T + 1800 }]);
  expect(await destination("suppress", email, config)).toEqual({ status: "committed" });
  const full = await snapshot();
  expect(full.events).toHaveLength(2);
  expect(full.guards).toEqual([]);
  expect(await destination("write", "User.Name+Tag@xn--bcher-kva.example", config)).toEqual({
    status: "limited", retryAfter: 60,
  });
  expect(await snapshot()).toEqual(full);
  expect(await destination("suppress", email.toLowerCase(), config)).toEqual({ status: "committed" });
});

it.each(["fail", "tamper"] as const)("rolls back event and effect on %s, keeping the earlier commit", async action => {
  expect(await destination("suppress", "other@example.org")).toEqual({ status: "committed" });
  const before = await snapshot();
  await expect(destination(action)).rejects.toThrow(action === "fail" ? /UNIQUE/ : /CHECK/);
  expect(await snapshot()).toEqual(before);
});

it("serializes concurrent requests by bucket and key using actual D1 time", async () => {
  const rate = new D1StudentSourceRate(db, { ...defaults, googleMinute: 2 });
  const start = await sql(`SELECT ${clock} AS t`).first("t");
  const results = await Promise.all(Array.from({ length: 5 }, () => rate.reserveGoogleSource(ip)));
  expect(results.filter(r => r.status === "committed")).toHaveLength(2);
  expect(results.filter(r => r.status === "limited")).toHaveLength(3);
  const end = await sql(`SELECT ${clock} AS t`).first("t");
  const full = await snapshot();
  expect(full.events).toHaveLength(2);
  for (const event of full.events) {
    expect(event).toMatchObject({ bucket: "google_source", key_hash: sourceHash });
    expect(event.accepted_at).toBeGreaterThanOrEqual(start);
    expect(event.accepted_at).toBeLessThanOrEqual(end);
  }
  expect(await rate.reserveMagicSource(ip)).toEqual({ status: "committed" });
  expect(await rate.reserveGoogleSource("192.0.2.2")).toEqual({ status: "committed" });
  expect(await snapshot()).toEqual({ ...full, guards: [], events: [...full.events,
    expect.objectContaining({ bucket: "magic_source", key_hash: sourceHash }),
    expect.objectContaining({ bucket: "google_source", key_hash: expect.not.stringMatching(sourceHash) }),
  ] });
});

it("never overwrites or retries an event ID collision", async () => {
  const rate = new D1StudentSourceRate(db);
  expect(await rate.reserveGoogleSource(ip)).toEqual({ status: "committed" });
  const before = await snapshot();
  const random = vi.spyOn(crypto, "randomUUID").mockReturnValue(before.events[0].id);
  try {
    expect(await rate.reserveMagicSource(ip)).toEqual({ status: "unknown" });
    expect(random).toHaveBeenCalledTimes(1);
  } finally { random.mockRestore(); }
  expect(await snapshot()).toEqual(before);
});

it.each(["rollback", "rejected", "lost", "malformed"])("distinguishes %s by evidence only", async mode => {
  const before = await snapshot();
  const calls: string[] = [];
  const rate = new D1StudentSourceRate({ withSession(constraint) {
    calls.push(constraint);
    const session = db.withSession(constraint);
    return {
      prepare(query) {
        return session.prepare(["rollback", "rejected"].includes(mode) ?
          query.replace("changes() =", "changes() + 1 =") : query);
      },
      async batch(plan) {
        calls.push("batch");
        try {
          const result = await session.batch(plan);
          if (mode === "lost") throw new Error(ip);
          return result.slice(0, -1);
        } catch (error) {
          if (mode === "rollback" && /CHECK/.test(String(error)) &&
              JSON.stringify(before) === JSON.stringify(await snapshot())) throw new ConfirmedStudentRateRollback();
          throw error;
        }
      },
    };
  } });
  expect(await rate.reserveMagicSource(ip)).toEqual({ status: mode === "rollback" ? "rolled-back" : "unknown" });
  expect(calls).toEqual(["first-primary", "batch"]);
  const committed = mode === "lost" || mode === "malformed";
  expect(await snapshot()).toEqual({ ...before, events: committed ?
    [expect.objectContaining({ bucket: "magic_source", key_hash: sourceHash })] : [] });
});
