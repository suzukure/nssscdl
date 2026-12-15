import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, beforeEach, expect, it, vi } from "vitest";
import { hashStudentAuthToken } from "../../src/application/student-auth-primitives";
import { StudentMagicRequest, type MagicCommand } from "../../src/application/student-magic-request";
import { D1StudentSourceRate } from "../../src/infrastructure/d1-student-auth-rate";
import { ConfirmedMagicRollback, D1StudentMagicStore } from "../../src/infrastructure/d1-student-magic-request";

const db = env.AUTH_DB;
const sql = (q: string) => db.prepare(q);
const rows = async (table: string) => (await sql(`SELECT * FROM ${table} ORDER BY rowid`).all()).results;
const events = () => rows("student_auth_rate_events");
const challenges = () => rows("student_magic_challenges");
const snapshot = async () => ({
  challenges: await challenges(), guards: await rows("command_guards"), invites: await rows("student_invitations"),
  contacts: await rows("student_contacts"), accounts: await rows("student_accounts"), students: await rows("students"),
  access: await rows("student_security_access"), mode: await rows("student_registration_settings"),
  preauth: await rows("student_auth_preauth"), sessions: await rows("student_sessions"),
  proofs: await rows("student_registration_proofs"), google: await rows("student_google_flows"),
});
const T = 400000;
const clock = "CAST(strftime('%s','now') AS INTEGER)";
const browser = { preauthHash: "a".repeat(64), platformIp: "2001:db8::1" };
const email = "User.Name+Tag@BÜCHER.Example";
const key = "User.Name+Tag@xn--bcher-kva.example";
const hash = "bcce61a1c788b7f9b19fc813c546322dad574a3ff05b94bbf87fa8ff6530e65a";
const token = "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8";
const invitation = "ea866a757e4c38babfa8127cbe9a409d3e1f93a00ff1488ff735fcf917afffd0";
const input = { email: " " + email + " ", turnstileToken: "stub" };
const verified = { verify: async () => "verified" as const };
const suppressed = { status: "suppressed" };
const unknown = { status: "unknown", code: "SERVICE_UNAVAILABLE" };
const oldHash = "c".repeat(64);
const source = expect.objectContaining({ bucket: "magic_source" });
const destination = expect.objectContaining({ bucket: "magic_destination", key_hash: hash, accepted_at: T });

beforeAll(async () => {
  await applyD1Migrations(db, [...env.RESERVATION_MIGRATIONS, ...env.PROVIDER_MIGRATIONS, ...env.AUTH_FLOW_MIGRATIONS]);
});

beforeEach(async () => {
  await db.batch(["student_magic_challenges", "student_google_flows", "student_invitations", "student_auth_preauth",
    "student_auth_rate_events", "student_contacts", "student_accounts", "student_security_access", "students",
    "student_registration_settings"].map(table => sql("DELETE FROM " + table)));
  await db.batch([sql("INSERT INTO student_auth_preauth VALUES (?,?,?)").bind(browser.preauthHash, T, T + 1800),
    sql("INSERT INTO student_registration_settings VALUES (1,'open')")]);
});

function fixed(t = T) {
  return { withSession(constraint: "first-primary") {
    const session = db.withSession(constraint);
    return { prepare: (q: string) => session.prepare(q.replaceAll(clock, String(t))), batch: session.batch.bind(session) };
  } };
}
function request(invitationToken?: string, t = T) {
  return new StudentMagicRequest(new D1StudentSourceRate(fixed(t)), verified, new D1StudentMagicStore(fixed(t)))
    .request(browser, { ...input, invitationToken });
}

async function account() {
  await db.batch([
    sql("INSERT INTO students VALUES ('s','active',NULL)"),
    sql("INSERT INTO student_security_access VALUES ('s','active',1)"),
    sql("INSERT INTO student_accounts VALUES ('account','s','student')"),
    sql("INSERT INTO student_contacts VALUES ('s','Student',?,?,1)").bind(key, key),
  ]);
}
async function old() {
  await sql(`INSERT INTO student_magic_challenges VALUES
    (?,'student_magic_register',NULL,?,?,NULL,1,901,NULL,NULL)`).bind(oldHash, email, key).run();
}
async function invite(created = T, used: number | null = null, revoked: number | null = null) {
  await sql("INSERT INTO student_invitations VALUES (?,'inv','student_invitation','other@example.org',?,?,?,?)")
    .bind(invitation, created, created + 259200, used, revoked).run();
}

async function saved(result: Awaited<ReturnType<typeof request>>, login: boolean, selected: string | null, t = T, requested = email) {
  if (result.status !== "committed") throw new Error("missing committed delivery");
  expect(result.email).toBe(login ? key : requested);
  return {
    token_hash: await hashStudentAuthToken(result.token), purpose: login ? "student_magic_login" : "student_magic_register",
    account_id: login ? "account" : null, email: login ? key : requested, email_key: key, invitation_hash: selected,
    created_at: t, expires_at: t + 900, consumed_at: null, superseded_at: null,
  };
}

it.each(["missing", "invitation_only"])("uses the verified current login address with mode %s", async mode => {
  await account();
  await sql(mode === "missing" ? "DELETE FROM student_registration_settings" :
    "UPDATE student_registration_settings SET mode='invitation_only'").run();
  const before = await snapshot();
  const row = await saved(await request(token), true, null);
  expect(await snapshot()).toEqual({ ...before, challenges: [row] });
  expect(await events()).toEqual([source, destination]);
});

it.each([
  ["valid", T, null, null, invitation], ["inside", T - 259199, null, null, invitation],
  ["equal", T - 259200, null, null, null], ["future", T + 1, null, null, null],
  ["used", T - 2, T - 1, null, null], ["revoked", T - 2, null, T - 1, null],
  ["unknown", null, null, null, null], ["missing", null, null, null, null],
] as const)("selects only a valid invitation (%s) without consuming it", async (kind, created, used, revoked, selected) => {
  if (created !== null) await invite(created, used, revoked);
  await old();
  await sql("UPDATE student_registration_settings SET mode='invitation_only'").run();
  const before = await snapshot();
  const result = await request(kind === "missing" ? undefined : token);
  if (selected) {
    expect(await snapshot()).toEqual({ ...before, challenges: [
      { ...before.challenges[0], superseded_at: T }, await saved(result, false, selected),
    ] });
  } else {
    expect(result).toEqual(suppressed);
    expect(await snapshot()).toEqual(before);
  }
  expect(await events()).toEqual([source, destination]);
});

it.each(["suspended", "deleted"])("keeps both reservations and the old Challenge for %s", async state => {
  await account();
  await old();
  await invite();
  await sql(state === "deleted" ? "UPDATE students SET lifecycle='deleted',deleted_at=2" :
    "UPDATE student_security_access SET access_state='suspended'").run();
  const before = await snapshot();
  expect(await request(token)).toEqual(suppressed);
  expect(await events()).toEqual([source, destination]);
  expect(await snapshot()).toEqual(before);
});

async function unrelatedRows() {
  await invite();
  await db.batch([
    sql(`INSERT INTO student_magic_challenges VALUES
      (?,'student_magic_register',NULL,?,?,NULL,1,901,2,NULL),
      (?,'student_magic_register',NULL,?,?,NULL,1,901,NULL,3),
      (?,'student_magic_register',NULL,'other@example.org','other@example.org',NULL,1,901,NULL,NULL)`)
      .bind("1".repeat(64), email, key, "2".repeat(64), email, key, "3".repeat(64)),
    sql(`INSERT INTO student_google_flows VALUES ('flow',?,'student_google_login',?,?,?,'https://example.org',?,
      ?,?,NULL,NULL,NULL)`).bind(browser.preauthHash, "4".repeat(64), "5".repeat(64), token, invitation, T, T + 600),
  ]);
}

it.each(["active", "invitation_only", "missing mode", "mismatched email"] as const)(
  "runs the destination batch and suppresses at the minute limit with %s", async kind => {
    if (kind === "active" || kind === "mismatched email") await account();
    if (kind === "mismatched email") await sql("UPDATE student_contacts SET email='wrong@example.org'").run();
    if (kind === "invitation_only") await sql("UPDATE student_registration_settings SET mode='invitation_only'").run();
    if (kind === "missing mode") await sql("DELETE FROM student_registration_settings").run();
    await old();
    await unrelatedRows();
    await sql("INSERT INTO student_auth_rate_events VALUES ('e0','magic_destination',?,?)").bind(hash, T - 1).run();
    const prior = await events();
    const before = await snapshot();
    let batches = 0;
    const store = new D1StudentMagicStore({ withSession(constraint) {
      const session = fixed().withSession(constraint);
      return { prepare: session.prepare, async batch(plan) { batches++; return session.batch(plan); } };
    } });
    const app = new StudentMagicRequest(new D1StudentSourceRate(fixed()), verified, store);
    expect(await app.request(browser, input)).toEqual(suppressed);
    expect(batches).toBe(1);
    expect(await events()).toEqual([...prior, source]);
    expect(await snapshot()).toEqual(before);
  });

it("supersedes expired register then live login across purposes, preserving unrelated rows", async () => {
  await old();
  await account();
  await unrelatedRows();
  const before = await snapshot();
  const login = await saved(await request(token), true, invitation);
  const history = [{ ...before.challenges[0], superseded_at: T }, ...before.challenges.slice(1)];
  expect(await snapshot()).toEqual({ ...before, challenges: [...history, login] });
  await sql("UPDATE student_contacts SET email='new@example.org',email_key='new@example.org'").run();
  const moved = await snapshot();
  const registration = await saved(await request(token, T + 60), false, invitation, T + 60);
  expect(await snapshot()).toEqual({ ...moved, challenges: [
    ...history, { ...login, superseded_at: T + 60 }, registration,
  ] });
  expect(await events()).toEqual([source, destination, source,
    expect.objectContaining({ bucket: "magic_destination", accepted_at: T + 60, key_hash: hash })]);
});

it.each([[60, 1], [3600, 5], [86400, 10]] as const)("enforces the %i second window at %i", async (seconds, limit) => {
  await old();
  await db.batch(Array.from({ length: limit }, (_, i) =>
    sql("INSERT INTO student_auth_rate_events VALUES (?,'magic_destination',?,?)").bind("e" + i, hash, T - seconds + 1)));
  const prior = await events();
  const before = await snapshot();
  expect(await request()).toEqual(suppressed);
  expect(await events()).toEqual([...prior, source]);
  expect(await snapshot()).toEqual(before);
  const row = await saved(await request(undefined, T + 1), false, null, T + 1);
  expect(await challenges()).toEqual([{ ...before.challenges[0], superseded_at: T + 1 }, row]);
  expect(await events()).toEqual([...prior, source, source,
    expect.objectContaining({ bucket: "magic_destination", key_hash: hash, accepted_at: T + 1 })]);
});

it("serializes concurrent requests for the same key on the D1 clock", async () => {
  await sql(`UPDATE student_auth_preauth SET created_at=${clock},expires_at=${clock}+1800`).run();
  const app = new StudentMagicRequest(new D1StudentSourceRate(db), verified, new D1StudentMagicStore(db));
  const results = await Promise.all([email, key].map(value => app.request(browser, { ...input, email: value })));
  expect(results.map(r => r.status).sort()).toEqual(["committed", "suppressed"]);
  const all = await events();
  expect(all.filter(e => e.bucket === "magic_source")).toHaveLength(2);
  const reservations = all.filter(e => e.bucket === "magic_destination");
  expect(reservations).toHaveLength(1);
  const winner = results.findIndex(r => r.status === "committed");
  const result = results[winner];
  if (result.status !== "committed") throw new Error("missing winner");
  expect(result.email).toBe([email, key][winner]);
  const t = Number(reservations[0].accepted_at);
  expect(await challenges()).toEqual([await saved(result, false, null, t, [email, key][winner])]);
  expect(await rows("command_guards")).toEqual([]);
});

it.each([
  "DELETE FROM student_registration_settings", "DELETE FROM student_accounts", "DELETE FROM student_security_access",
  "UPDATE student_contacts SET email='wrong@example.org'", "UPDATE student_contacts SET verified_at='invalid'",
])("does not infer registration from inconsistent state: %s", async change => {
  if (!change.includes("settings")) await account();
  await sql(change).run();
  await old();
  const before = await snapshot();
  let certified = false;
  const store = new D1StudentMagicStore({ withSession(constraint) {
    const session = fixed().withSession(constraint);
    return { prepare: session.prepare, async batch(plan) {
      try { return await session.batch(plan); } catch (error) {
        if (!/CHECK/.test(String(error)) || JSON.stringify(before) !== JSON.stringify(await snapshot()) ||
            (await events()).length !== 1) throw error;
        certified = true;
        throw new ConfirmedMagicRollback();
      }
    } };
  } });
  expect(await new StudentMagicRequest(new D1StudentSourceRate(fixed()), verified, store).request(browser, input))
    .toEqual({ status: "rolled-back", code: "INTEGRITY_STATE_UNAVAILABLE" });
  expect(certified).toBe(true);
  expect(await snapshot()).toEqual(before);
  expect(await events()).toEqual([source]);
});

it.each(["insert", "mode", "access", "preauth", "invitation", "expiry", "old", "rate", "token", "id"] as const)(
  "rolls back the entire destination on %s without inferring rollback from an exception", async fault => {
    await old();
    await invite();
    if (fault === "access") await account();
    if (fault === "id") {
      await sql("INSERT INTO student_auth_rate_events VALUES ('00000000-0000-4000-8000-000000000001','google_source',?,1)").bind(hash).run();
    }
    const prior = await events();
    const before = await snapshot();
    let calls = 0;
    let failed = false;
    let injected = false;
    const store = new D1StudentMagicStore({ withSession(constraint) {
      const session = fixed().withSession(constraint);
      return {
        prepare(q) {
          if (fault === "insert" && q.includes("INSERT INTO student_magic_challenges")) {
            injected = true;
            q = q.replace("captured_at+900", "captured_at+901");
          }
          if (q.includes("changes() = (json_extract")) {
            const time = fault === "expiry" ? T + 900 : fault === "invitation" ? T + 259200 : T + 1800;
            if (["preauth", "invitation", "expiry"].includes(fault)) {
              injected = true;
              const table = fault === "preauth" ? "student_auth_preauth" :
                fault === "invitation" ? "student_invitations" : "student_magic_challenges";
              const at = q.lastIndexOf("FROM " + table);
              const end = q.indexOf(" < expires_at", at);
              q = q.slice(0, at) + q.slice(at, end).replaceAll(clock, String(time)) + q.slice(end);
            }
          }
          return session.prepare(q);
        },
        async batch(plan) {
          calls++;
          const mutations: Record<string, string> = {
            mode: "UPDATE student_registration_settings SET mode='invitation_only'",
            access: "UPDATE student_security_access SET access_state='suspended'",
            old: "UPDATE student_magic_challenges SET superseded_at=1 WHERE superseded_at IS NOT NULL",
            rate: "DELETE FROM student_auth_rate_events WHERE bucket='magic_destination'",
          };
          const mutation = mutations[fault];
          if (mutation) {
            // Insert after the Challenge INSERT; one changed row preserves changes() for the final assertion.
            plan.splice(plan.length - 6, 0, session.prepare(mutation));
            injected = true;
          }
          try { return await session.batch(plan); } catch (error) {
            failed = /CHECK/.test(String(error));
            throw error;
          }
        },
      };
    } });
    const app = new StudentMagicRequest(new D1StudentSourceRate(fixed()), verified, {
      async execute(c: MagicCommand) {
        if (fault === "token") return store.execute({ ...c, tokenHash: oldHash });
        if (fault !== "id") return store.execute(c);
        const random = vi.spyOn(crypto, "randomUUID").mockReturnValueOnce("00000000-0000-4000-8000-000000000001");
        try { return await store.execute(c); } finally { random.mockRestore(); }
      },
    });
    expect(await app.request(browser, { ...input, invitationToken: token })).toEqual(unknown);
    expect(calls).toBe(1);
    expect(injected || fault === "token" || fault === "id").toBe(true);
    expect(failed).toBe(true);
    expect(await events()).toEqual([...prior, source]);
    expect(await snapshot()).toEqual(before);
  });

it.each(["mode", "expired", "unreadable"] as const)("rechecks Primary after certified rollback: %s", async kind => {
  await old();
  let reads = 0;
  let calls = 0;
  const store = new D1StudentMagicStore({ withSession(constraint) {
    reads++;
    if (reads > 1 && kind === "unreadable") throw new Error("private");
    const session = fixed().withSession(constraint);
    return { prepare: session.prepare, async batch(plan) {
      calls++;
      await sql(kind === "mode" ? "UPDATE student_registration_settings SET mode='invitation_only'" :
        "DELETE FROM student_auth_preauth").run();
      const before = await snapshot();
      try { return await session.batch(plan); } catch (error) {
        if (/CHECK/.test(String(error)) && JSON.stringify(before) === JSON.stringify(await snapshot()) &&
            (await events()).length === 1) throw new ConfirmedMagicRollback();
        throw error;
      }
    } };
  } });
  const app = new StudentMagicRequest(new D1StudentSourceRate(fixed()), verified, store);
  expect(await app.request(browser, input)).toEqual({ status: "rolled-back",
    code: kind === "unreadable" ? "SERVICE_UNAVAILABLE" : "AUTH_FLOW_INVALID" });
  expect([calls, reads]).toEqual([1, 2]);
  expect(await events()).toEqual([source]);
});

it.each(["lost", "truncated", "failed", "extra", "id", "token_hash", "email", "captured_at", "stored_purpose",
  "account_id", "invitation_hash", "expires_at", "rate"] as const)(
  "withholds delivery after committed but %s response", async fault => {
    await old();
    const before = await snapshot();
    let batches = 0;
    const store = new D1StudentMagicStore({ withSession(constraint) {
      const session = fixed().withSession(constraint);
      return { prepare: session.prepare, async batch(plan) {
        batches++;
        const result = await session.batch(plan);
        if (fault === "lost") throw new Error(email);
        if (fault === "truncated") return result.slice(0, -1);
        if (fault === "failed") return [{ ...result[0], success: false }, ...result.slice(1)];
        const index = fault === "rate" ? result.length - 2 : result.length - 5;
        result[index].results = [{ ...result[index].results[0], [fault === "rate" ? "saved" : fault]: "wrong" }];
        return result;
      } };
    } });
    const app = new StudentMagicRequest(new D1StudentSourceRate(fixed()), verified, store);
    expect(await app.request(browser, input)).toEqual(unknown);
    expect(batches).toBe(1);
    expect(await events()).toEqual([source, destination]);
    expect(await snapshot()).toEqual({ ...before, challenges: [{ ...before.challenges[0], superseded_at: T },
      { token_hash: expect.stringMatching(/^[0-9a-f]{64}$/), purpose: "student_magic_register", account_id: null,
        email, email_key: key, invitation_hash: null, created_at: T, expires_at: T + 900, consumed_at: null,
        superseded_at: null }] });
  });

it.each(["rejected", "unavailable", "unknown", "prepare", "preauth"] as const)(
  "keeps the independent source commit on %s before destination execution", async fault => {
    await old();
    const before = await snapshot();
    let sessions = 0;
    let batches = 0;
    const store = new D1StudentMagicStore({ withSession(constraint) {
      sessions++;
      const session = fixed(fault === "preauth" ? T + 1800 : T).withSession(constraint);
      return {
        prepare(q) {
          if (fault === "prepare" && q.includes("INSERT INTO student_magic_challenges")) throw new Error(email);
          return session.prepare(q);
        },
        async batch(plan) { batches++; return session.batch(plan); },
      };
    } });
    const app = new StudentMagicRequest(new D1StudentSourceRate(fixed()), { async verify() {
      if (fault === "unknown") throw new Error(input.turnstileToken);
      return fault === "rejected" || fault === "unavailable" ? fault : "verified";
    } }, store);
    const code = fault === "rejected" ? "AUTH_CHALLENGE_REJECTED" :
      fault === "preauth" ? "AUTH_FLOW_INVALID" : "SERVICE_UNAVAILABLE";
    expect(await app.request(browser, input)).toEqual({ status: fault === "unknown" ? "unknown" : "not-started", code });
    expect([sessions, batches]).toEqual([Number(fault === "prepare" || fault === "preauth"), 0]);
    expect(await snapshot()).toEqual(before);
    expect(await events()).toEqual([source]);
  });
