import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, beforeEach, expect, it } from "vitest";
import { StudentMagicLogin, type MagicLoginContext } from "../../src/application/student-magic-login";
import { StudentMagicRequest } from "../../src/application/student-magic-request";
import { D1StudentSourceRate } from "../../src/infrastructure/d1-student-auth-rate";
import { D1StudentMagicStore } from "../../src/infrastructure/d1-student-magic-request";
import { ConfirmedMagicLoginRollback, D1StudentMagicLoginStore } from "../../src/infrastructure/d1-student-magic-login";
import { D1StudentGoogleStore } from "../../src/infrastructure/d1-student-google-flow";
import { D1StudentAccessGuard } from "../../src/infrastructure/d1-student-access-guard";
import { hashToken, request, token as state } from "../integration/student-session-fixture";

const db = env.AUTH_DB;
const sql = (q: string) => db.prepare(q);
const T = 400000;
const clock = "CAST(strftime('%s','now') AS INTEGER)";
const sender = { preauthHash: "a".repeat(64), platformIp: "2001:db8::1" };
const old = { id: "old", tokenHash: "c".repeat(64) };
const browser = { preauthHash: "b".repeat(64), oldSession: old };
const email = "User+tag@example.org";
const redirectUri = "https://example.org/api/auth/student/google/callback";
const unknown = { status: "unknown", code: "SERVICE_UNAVAILABLE" };
const invalid = { status: "not-started", code: "AUTH_FLOW_INVALID" };
const rows = async (table: string) => (await sql(`SELECT * FROM ${table} ORDER BY rowid`).all()).results;
const tables = ["student_registration_proofs", "student_google_flows", "student_magic_challenges",
  "student_invitations", "student_auth_preauth", "student_sessions", "student_contacts", "student_accounts",
  "student_security_access", "student_reservations", "lesson_slots", "schedule_months", "students",
  "student_registration_settings", "student_auth_rate_events", "command_guards"];
async function snapshot() {
  return Object.fromEntries(await Promise.all(tables.map(async table => [table, await rows(table)] as const)));
}
function fixed(t = T) {
  return { withSession(constraint: "first-primary") {
    const session = db.withSession(constraint);
    return { prepare: (q: string) => session.prepare(q.replaceAll(clock, String(t))), batch: session.batch.bind(session) };
  } };
}
let bearer: string;
beforeAll(async () => {
  await applyD1Migrations(db, [...env.RESERVATION_MIGRATIONS, ...env.PROVIDER_MIGRATIONS, ...env.AUTH_FLOW_MIGRATIONS]);
});
beforeEach(async () => {
  await db.batch(tables.map(table => sql("DELETE FROM " + table)));
  await db.batch([
    sql("INSERT INTO students VALUES ('s','active',NULL),('other','active',NULL)"),
    sql("INSERT INTO student_security_access VALUES ('s','active',1),('other','active',1)"),
    sql("INSERT INTO student_accounts VALUES ('account','s','student'),('another','other','student')"),
    sql("INSERT INTO student_contacts VALUES ('s','Student',?,?,1)").bind(email, email),
    sql("INSERT INTO student_registration_settings VALUES (1,'invitation_only')"),
    sql("INSERT INTO schedule_months VALUES ('m','2026-12',1,1,1)"),
    sql("INSERT INTO lesson_slots VALUES ('slot','m','2026-12-01','10:00','11:00',100,3700,'enabled')"),
    sql("INSERT INTO student_reservations VALUES ('r','s','slot','confirmed','standard','standard',1,NULL,1)"),
    sql(`INSERT INTO student_sessions VALUES ('old','account','student',?,1,100,NULL),
      ('keep','account','student',?,1,2000000,NULL),('another','another','student',?,1,2000000,NULL)`)
      .bind(old.tokenHash, "d".repeat(64), "e".repeat(64)),
    sql("INSERT INTO student_invitations VALUES (?,'inv','student_invitation',?,?,?,NULL,NULL)")
      .bind("f".repeat(64), email, T, T + 259200),
    ...[sender, browser].flatMap(({ preauthHash }, i) => {
      const source = String(i).repeat(64);
      const address = i + "@example.org";
      return [
        sql("INSERT INTO student_auth_preauth VALUES (?,?,?)").bind(preauthHash, T - 10, T + 1790),
        sql(`INSERT INTO student_magic_challenges VALUES
          (?,'student_magic_register',NULL,?,?,NULL,?,?,?,NULL)`).bind(source, address, address, T - 5, T + 895, T - 1),
        sql(`INSERT INTO student_registration_proofs VALUES
          (?,?,'student_magic_register',NULL,NULL,?,?,NULL,?,?)`).bind(preauthHash, source, address, address, T - 1, T + 895),
        sql(`INSERT INTO student_google_flows VALUES (?,?,'student_google_login',?,?,?,?,NULL,?,?,NULL,NULL,NULL)`)
          .bind("flow" + i, preauthHash, String(i + 2).repeat(64), String(i + 4).repeat(64), state, redirectUri, T, T + 600),
      ];
    }),
    sql(`INSERT INTO student_google_flows VALUES ('claimed',?,'student_google_login',?,?,NULL,?,NULL,?,?,?,NULL,NULL)`)
      .bind(browser.preauthHash, "6".repeat(64), "7".repeat(64), redirectUri, T - 2, T + 598, T - 1),
    sql("UPDATE student_google_flows SET state_hash=? WHERE id='flow1'").bind(await hashToken(state)),
  ]);
  const source = fixed();
  const result = await new StudentMagicRequest(new D1StudentSourceRate(source), { verify: async () => "verified" },
    new D1StudentMagicStore(source)).request(sender, { email, turnstileToken: "stub" });
  if (result.status !== "committed") throw new Error("Challenge missing");
  bearer = result.token;
});

const login = (context: MagicLoginContext = browser, token = bearer, t = T) =>
  new StudentMagicLogin(new D1StudentMagicLoginStore(fixed(t))).consume(context, token);

it.each(["expired", "revoked", "absent"])("issues for another Browser with %s old target", async kind => {
  if (kind === "revoked") await sql("UPDATE student_sessions SET revoked_at=10 WHERE id='old'").run();
  if (kind === "absent") await sql("DELETE FROM student_registration_settings").run();
  const before = await snapshot();
  const t = T + 899;
  const result = await login(kind === "absent" ? { ...browser, oldSession: null } : browser, bearer, t);
  expect(result.status).toBe("committed");
  if (result.status !== "committed") throw new Error("Session missing");
  const tokenHash = await hashToken(result.token);
  expect(result.expiresAt).toBe(t + 2592000);
  const after = await snapshot();
  const sessionId = after.student_sessions.at(-1)?.id;
  expect(sessionId).toEqual(expect.any(String));
  expect(after).toEqual({ ...before,
    student_sessions: [...before.student_sessions.map(row => row.id === "old" && kind === "expired"
      ? { ...row, revoked_at: t } : row), { id: sessionId, account_id: "account", role_scope: "student",
      token_hash: tokenHash, created_at: t, expires_at: t + 2592000, revoked_at: null }],
    student_magic_challenges: [...before.student_magic_challenges.slice(0, 2),
      { ...before.student_magic_challenges[2], token_hash: await hashToken(bearer), consumed_at: t }],
    student_google_flows: before.student_google_flows.slice(0, 1),
    student_registration_proofs: before.student_registration_proofs.slice(0, 1),
    student_auth_preauth: before.student_auth_preauth.slice(0, 1),
  });
  const input = request("__Host-student_session=" + result.token);
  expect(await new D1StudentAccessGuard(fixed(t)).resolve(input)).toEqual({
    status: "authenticated", context: { sessionId, tokenHash, studentId: "s" },
  });
  expect(await new D1StudentAccessGuard(fixed(result.expiresAt)).authorize(input)).toEqual({ status: "unauthenticated" });
  expect(await login({ ...sender, oldSession: null })).toEqual(invalid);
  expect(await snapshot()).toEqual(after);
});

it.each([
  ["expired", "UPDATE student_magic_challenges SET created_at=399100,expires_at=400000"],
  ["future", "UPDATE student_magic_challenges SET created_at=400001,expires_at=400901"],
  ["used", "UPDATE student_magic_challenges SET consumed_at=400000"],
  ["superseded", "UPDATE student_magic_challenges SET superseded_at=400000"],
  ["register", "UPDATE student_magic_challenges SET purpose='student_magic_register',account_id=NULL"],
  ["preauth", "UPDATE student_auth_preauth SET created_at=398200,expires_at=400000"],
  ["changed", "UPDATE student_contacts SET email='new@example.org',email_key='new@example.org'"],
  ["suspended", "UPDATE student_security_access SET access_state='suspended'"],
  ["deleted", "UPDATE students SET lifecycle='deleted',deleted_at=1"],
  ["missing access", "DELETE FROM student_security_access"],
  ["missing contact", "DELETE FROM student_contacts"],
  ["invalid key", "UPDATE student_contacts SET email_key='bad'"],
  ["unknown", ""], ["malformed", ""], ["missing browser", ""],
])("rejects %s without partial writes", async (kind, mutation) => {
  if (mutation) await sql(mutation + (mutation.includes("magic_challenges") ? " WHERE account_id IS NOT NULL" : "")).run();
  const before = await snapshot();
  const context = kind === "missing browser" ? { ...browser, preauthHash: "9".repeat(64) } : browser;
  const result = await login(context, kind === "unknown" ? state : kind === "malformed" ? bearer + "=" : bearer);
  expect(result).toEqual(["missing access", "missing contact", "invalid key"].includes(kind)
    ? { status: "not-started", code: "INTEGRITY_STATE_UNAVAILABLE" } : invalid);
  expect(await snapshot()).toEqual(before);
});

it("allows one competing Browser only", async () => {
  await db.batch([
    sql(`UPDATE student_auth_preauth SET created_at=${clock},expires_at=${clock}+1800`),
    sql(`UPDATE student_magic_challenges SET created_at=${clock},expires_at=${clock}+900 WHERE account_id IS NOT NULL`),
  ]);
  const app = new StudentMagicLogin(new D1StudentMagicLoginStore(db));
  const results = await Promise.all([app.consume(browser, bearer), app.consume({ ...sender, oldSession: null }, bearer)]);
  expect(results.filter(r => r.status === "committed")).toHaveLength(1);
  expect([invalid, unknown]).toContainEqual(results.find(r => r.status !== "committed"));
  expect(await rows("student_sessions")).toHaveLength(4);
  expect(await rows("student_auth_preauth")).toHaveLength(1);
  expect(await rows("command_guards")).toEqual([]);
  const challenge = (await rows("student_magic_challenges"))[2];
  const issued = (await rows("student_sessions"))[3];
  expect(challenge.consumed_at).toBe(issued.created_at);
  expect(Number(challenge.consumed_at)).toBeGreaterThanOrEqual(Number(challenge.created_at));
  expect(Number(challenge.consumed_at)).toBeLessThan(Number(challenge.expires_at));
});

it.each(["claim first", "consume first"])("prevents delayed Google completion (%s)", async order => {
  const callback = async () => new D1StudentGoogleStore(fixed()).execute({
    kind: "code", stateHash: await hashToken(state), preauthHash: browser.preauthHash, redirectUri,
  });
  if (order === "claim first") expect((await callback()).status).toBe("committed");
  expect((await login()).status).toBe("committed");
  const after = await snapshot();
  expect(after.student_google_flows.map(r => r.id)).toEqual(["flow0"]);
  expect(await callback()).toEqual(invalid);
  expect(await snapshot()).toEqual(after);
});

it("rejects a Google claim planned before Magic Commit but executed after it", async () => {
  let calls = 0;
  let after: Awaited<ReturnType<typeof snapshot>> | undefined;
  const google = new D1StudentGoogleStore({ withSession(constraint) {
    const session = fixed().withSession(constraint);
    return { prepare: session.prepare, async batch(plan) {
      calls++;
      if ((await login()).status !== "committed") throw new Error("missing Magic Commit");
      after = await snapshot();
      return session.batch(plan);
    } };
  } });
  expect(await google.execute({ kind: "code", preauthHash: browser.preauthHash,
    stateHash: await hashToken(state), redirectUri })).toEqual(unknown);
  expect(calls).toBe(1);
  expect(after).toBeDefined();
  expect(await snapshot()).toEqual(after);
});

it.each(["prepare", "role", "initial access", "final access", "contact", "expiry", "browser expiry",
  "proof", "verifier", "insert", "guard", "old hash", "id collision", "hash collision", "late failure"])(
  "keeps all rows on %s", async fault => {
    if (fault === "browser expiry") {
      await sql("UPDATE student_auth_preauth SET created_at=398201,expires_at=400001").run();
    }
    const before = await snapshot();
    let calls = 0;
    let rejected = false;
    const store = new D1StudentMagicLoginStore({ withSession(constraint) {
      const session = fixed().withSession(constraint);
      return {
        prepare(q) {
          if (fault === "prepare" && q.startsWith("INSERT INTO student_sessions")) throw new Error("private");
          // Project an inconsistent read without disabling the immutable binding or CHECK.
          if (fault === "role") q = q.replace("a.role_scope,s.lifecycle", "'admin' AS role_scope,s.lifecycle");
          if (fault === "verifier") q = q.replace(",code_verifier=NULL", "");
          if (fault === "proof") q = q.replace("DELETE FROM student_registration_proofs WHERE", "DELETE FROM student_registration_proofs WHERE 0 AND");
          if (fault === "insert") q = q.replace("?,?,?,'student',captured_at", "?,?,?,NULL,captured_at");
          if (fault === "guard") q = q.replace("DELETE FROM command_guards", "UPDATE command_guards SET ok=0");
          if (q.includes("browserExpires") && q.startsWith("UPDATE command_guards SET ok")) {
            if (fault === "expiry") q = q.replaceAll(clock, String(T + 900));
            if (fault === "browser expiry") q = q.replaceAll(clock, String(T + 1));
          }
          return session.prepare(q);
        },
        async batch(plan) {
          calls++;
          const stop = session.prepare("UPDATE student_security_access SET access_state='suspended' WHERE student_id='s'");
          if (fault === "initial access") {
            plan.unshift(stop);
            // Restore after the initial check so the final check alone cannot catch the fault.
            plan.splice(4, 0, session.prepare("UPDATE student_security_access SET access_state='active' WHERE student_id='s'"));
          }
          if (fault === "final access") plan.splice(-7, 0, stop);
          if (fault === "contact") plan.splice(-7, 0, session.prepare("UPDATE student_contacts SET email='new@example.org',email_key='new@example.org'"));
          if (fault === "late failure") plan.push(session.prepare("INSERT INTO students VALUES ('s','active',NULL)"));
          try { return await session.batch(plan); } catch (error) { rejected = true; throw error; }
        },
      };
    } });
    const app = new StudentMagicLogin({ execute: c => store.execute({ ...c,
      sessionId: fault === "id collision" ? "keep" : c.sessionId,
      sessionHash: fault === "hash collision" ? "d".repeat(64) : c.sessionHash,
    }) });
    const result = await app.consume(fault === "old hash" ? { ...browser, oldSession: { ...old, tokenHash: "d".repeat(64) } } : browser, bearer);
    const early = fault === "role" || fault === "prepare";
    expect(result).toEqual(early ? { status: "not-started",
      code: fault === "role" ? "INTEGRITY_STATE_UNAVAILABLE" : "SERVICE_UNAVAILABLE" } : unknown);
    expect(calls).toBe(early ? 0 : 1);
    expect(rejected).toBe(!early);
    expect(await snapshot()).toEqual(before);
  });

it.each(["race", "constraint", "read failure"])("classifies independently confirmed rollback (%s)", async fault => {
  let reads = 0;
  let batches = 0;
  if (fault === "race") await sql("UPDATE student_magic_challenges SET created_at=399101,expires_at=400001 WHERE account_id IS NOT NULL").run();
  const before = await snapshot();
  const store = new D1StudentMagicLoginStore({ withSession(constraint) {
    reads++;
    if (reads === 2 && fault === "read failure") throw new Error("private");
    const session = fixed(reads === 2 ? T + 1 : T).withSession(constraint);
    return { prepare: session.prepare, async batch() { batches++; throw new ConfirmedMagicLoginRollback(); } };
  } });
  expect(await new StudentMagicLogin(store).consume(browser, bearer)).toEqual({ status: "rolled-back",
    code: fault === "race" ? "AUTH_FLOW_INVALID" : fault === "constraint" ? "INTEGRITY_STATE_UNAVAILABLE" : "SERVICE_UNAVAILABLE" });
  expect([reads, batches]).toEqual([2, 1]);
  expect(await snapshot()).toEqual(before);
});

it.each(["lost", "short", "failed", "removed", "id", "captured_at", "role_scope", "account_id",
  "token_hash", "session_id", "expires_at", "revoked_at"])("withholds token after Commit (%s)", async fault => {
  let batches = 0;
  let primary = 0;
  const before = await snapshot();
  const store = new D1StudentMagicLoginStore({ withSession(constraint) {
    primary++;
    const session = fixed().withSession(constraint);
    return { prepare: session.prepare, async batch(plan) {
      batches++;
      const results = await session.batch(plan);
      if (fault === "lost") throw new Error("private");
      if (fault === "short") return results.slice(0, -1);
      if (fault === "failed") return [{ ...results[0], success: false }, ...results.slice(1)];
      const part = results[results.length - (fault === "removed" ? 1 : 2)];
      part.results = [{ ...part.results[0], [fault === "removed" ? "id" : fault]: "wrong" }];
      return results;
    } };
  } });
  expect(await new StudentMagicLogin(store).consume(browser, bearer)).toEqual(unknown);
  expect([primary, batches]).toEqual([1, 1]);
  const after = await snapshot();
  expect(after.student_sessions).toHaveLength(before.student_sessions.length + 1);
  expect(after.student_sessions[0].revoked_at).toBe(T);
  expect(after.student_magic_challenges[2].consumed_at).toBe(T);
  expect(after.student_auth_preauth).toEqual(before.student_auth_preauth.slice(0, 1));
  expect(after.command_guards).toEqual([]);
});
