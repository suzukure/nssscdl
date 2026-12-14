import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, beforeEach, expect, it, vi } from "vitest";
import { StudentAuthCsrfHttpAdapter } from "../../src/http/student-auth-csrf";
import { D1StudentAccessGuard } from "../../src/infrastructure/d1-student-access-guard";
import { ConfirmedPreauthRollback, D1StudentPreauthStore } from "../../src/infrastructure/d1-student-preauth";
import { hashToken, token } from "../integration/student-session-fixture";

const db = env.AUTH_DB;
const sql = (query: string) => db.prepare(query);
const origin = "https://nssscdl.test";
const name = "__Host-student_preauth";
const old = name + "=" + token;
const get = (cookie = "") => new Request(origin + "/api/auth/student/csrf", {
  headers: { cookie, "sec-fetch-site": "same-origin" },
});
const post = (cookie: string, csrf: string) => new Request(origin + "/api/auth/student/google/start", {
  method: "POST", headers: { origin, cookie, "x-csrf-token": csrf },
});
const adapter = (store = new D1StudentPreauthStore(db)) =>
  new StudentAuthCsrfHttpAdapter(new D1StudentAccessGuard(db), store, origin);
const rows = async (table: string) => (await sql(`SELECT * FROM ${table} ORDER BY rowid`).all()).results;
const snapshot = async () => ({
  preauth: await rows("student_auth_preauth"), guards: await rows("command_guards"),
  sessions: await rows("student_sessions"), flows: await rows("student_google_flows"),
  reservations: await rows("student_reservations"), access: await rows("student_security_access"),
});
const clock = "CAST(strftime('%s','now') AS INTEGER)";
const seedOld = async () => sql("INSERT INTO student_auth_preauth VALUES (?,100,1900)").bind(await hashToken()).run();

beforeAll(async () => {
  await applyD1Migrations(db, [...env.RESERVATION_MIGRATIONS, ...env.PROVIDER_MIGRATIONS, ...env.AUTH_FLOW_MIGRATIONS]);
  const start = Date.parse("2099-11-15T10:00:00+09:00") / 1000;
  await db.batch([
    sql("INSERT INTO students VALUES ('student','active',NULL)"),
    sql("INSERT INTO student_security_access VALUES ('student','active',0)"),
    sql("INSERT INTO student_accounts VALUES ('account','student','student')"),
    sql(`INSERT INTO student_sessions VALUES ('session','account','student',?,${clock}-1,${clock}+3600,NULL)`)
      .bind(await hashToken()),
    sql("INSERT INTO schedule_months VALUES ('month','2099-11',0,0,0)"),
    sql("INSERT INTO lesson_slots VALUES ('slot','month','2099-11-15','10:00','11:00',?,?,'enabled')").bind(start, start + 3600),
    sql("INSERT INTO student_reservations VALUES ('reservation','student','slot','student_cancelled','standard',NULL,0,1,1)"),
    sql(`INSERT INTO student_auth_preauth VALUES (?,${clock},${clock}+1800)`).bind("b".repeat(64)),
    sql(`INSERT INTO student_google_flows VALUES ('flow',?,'student_google_login',?,?,'verifier',
      'https://nssscdl.test/callback',NULL,${clock},${clock}+600,NULL,NULL,NULL)`)
      .bind("b".repeat(64), "c".repeat(64), "d".repeat(64)),
  ]);
});

beforeEach(async () => {
  await sql("DELETE FROM student_auth_preauth WHERE token_hash <> ?").bind("b".repeat(64)).run();
});

async function expectedCsrf(raw: string) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode("student-preauth-csrf-v1:" + raw));
  return btoa(String.fromCharCode(...new Uint8Array(digest))).replaceAll("+", "-").replaceAll("/", "_").slice(0, -1);
}

async function issued(response: Response) {
  expect(response.status).toBe(200);
  const header = response.headers.get("set-cookie") ?? "";
  const match = /^__Host-student_preauth=([A-Za-z0-9_-]{43}); Secure; HttpOnly; SameSite=Lax; Path=\/; Max-Age=(\d+)$/.exec(header);
  expect(match).not.toBeNull();
  const raw = match![1];
  expect(Number(match![2])).toBeGreaterThan(0);
  expect(Number(match![2])).toBeLessThanOrEqual(1800);
  const csrf = await expectedCsrf(raw);
  expect(await response.json()).toEqual({ scope: "preauth", csrfToken: csrf });
  const hash = await hashToken(raw);
  const row = await sql("SELECT * FROM student_auth_preauth WHERE token_hash = ?").bind(hash).first();
  expect(row).toEqual({ token_hash: hash, created_at: expect.any(Number), expires_at: row!.created_at + 1800 });
  expect(JSON.stringify(await snapshot())).not.toContain(raw);
  return { cookie: name + "=" + raw, csrf, hash, row };
}

async function failed(response: Response) {
  expect(response.status).toBe(503);
  expect(response.headers.has("set-cookie")).toBe(false);
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect(response.headers.get("referrer-policy")).toBe("no-referrer");
  expect(await response.json()).toEqual({ error: {
    code: "SERVICE_UNAVAILABLE", retry: "later", message: "現在サービスを利用できません。時間をおいて再度お試しください。",
  } });
}

it.each(["absent", "expired", "unknown"])("issues for %s and reuses without mutation", async (mode) => {
  if (mode === "expired") await seedOld();
  const before = await snapshot();
  const http = adapter();
  const result = await issued(await http.fetch(get(mode === "absent" ? "" : old)));
  expect(result.cookie).not.toBe(old);
  const after = await snapshot();
  expect(after).toEqual({ ...before, preauth: [...before.preauth, result.row] });
  const reuse = await http.fetch(get(result.cookie));
  expect(reuse.status).toBe(200);
  expect(reuse.headers.has("set-cookie")).toBe(false);
  expect(await reuse.json()).toEqual({ scope: "preauth", csrfToken: result.csrf });
  expect(await http.validateAnonymousUnsafe(post(result.cookie, result.csrf))).toEqual({ preauthHash: result.hash });
  expect(await http.validateAnonymousUnsafe(post(old, result.csrf))).toEqual({ error: "AUTH_FLOW_INVALID" });
  expect(await http.validateAnonymousUnsafe(post(result.cookie, await expectedCsrf(token)))).toEqual({ error: "CSRF_INVALID" });
  const session = await http.fetch(get("__Host-student_session=" + token + "; " + result.cookie));
  expect(await session.json()).toEqual({ scope: "session", csrfToken: "p35EDD5VELmGsajOaMrGPH6WzW74IYQLZ9g-3qTG_74" });
  expect((await http.fetch(get(result.cookie + "; " + result.cookie))).status).toBe(400);
  expect(await snapshot()).toEqual(after);
});

// Substitute only the D1 time expression for deterministic one-second boundaries.
it.each([[99, false], [100, true], [1899, true], [1900, false], [1901, false]] as const)(
  "evaluates at injected T=%i", async (time, expected) => {
    await seedOld();
    const before = await snapshot();
    const store = new D1StudentPreauthStore({ withSession(constraint) {
      const session = db.withSession(constraint);
      return { prepare: (query) => session.prepare(query.replace(clock, String(time))),
        batch: () => { throw new Error(); } };
    } });
    expect(await store.active(await hashToken())).toBe(expected);
    expect(await snapshot()).toEqual(before);
  },
);

it("keeps independent concurrent issuances and rolls back a real hash collision", async () => {
  await seedOld();
  const before = await snapshot();
  const http = adapter();
  const [a, b] = await Promise.all([http.fetch(get(old)), http.fetch(get(old))]);
  const first = await issued(a);
  const second = await issued(b);
  expect(first.hash).not.toBe(second.hash);
  const after = await snapshot();
  expect(after).toEqual({ ...before, preauth: expect.arrayContaining([...before.preauth, first.row, second.row]) });
  expect(after.preauth).toHaveLength(before.preauth.length + 2);
  // Force the old all-zero token. The UNIQUE failure must not overwrite it.
  const store = new D1StudentPreauthStore(db);
  const issue = vi.spyOn(store, "issue");
  const random = vi.spyOn(crypto, "getRandomValues").mockImplementationOnce((buffer) => buffer);
  try { await failed(await adapter(store).fetch(get(old))); } finally { random.mockRestore(); }
  expect(issue).toHaveBeenCalledExactlyOnceWith(await hashToken());
  expect(await snapshot()).toEqual(after);
});

it.each(["crypto", "lookup", "prepare", "rollback", "lost", "malformed"])(
  "expired replacement with %s failure never sends Cookie or CSRF", async (mode) => {
    await seedOld();
    const before = await snapshot();
    const calls: string[] = [];
    let rolledBack = false;
    const store = new D1StudentPreauthStore({ withSession(constraint) {
      calls.push(constraint);
      const session = db.withSession(constraint);
      return {
        prepare(query) {
          if (query.includes("INSERT INTO command_guards") && mode === "prepare") throw new Error(token);
          if (mode === "lookup") return session.prepare(query.replace("student_auth_preauth", "missing_source"));
          // Force a real CHECK failure after the INSERT.
          return session.prepare(mode === "rollback" ? query.replace("changes() = 1", "changes() = 0") : query);
        },
        async batch(plan) {
          calls.push("batch");
          try {
            const result = await session.batch(plan);
            if (mode === "lost") throw new Error(token);
            return mode === "malformed" ? result.slice(0, -1) : result;
          } catch (error) {
            if (mode !== "rollback" || !/CHECK/.test(String(error))) throw error;
            // Inject confirmed evidence only after isolated DB readback.
            rolledBack = JSON.stringify(await snapshot()) === JSON.stringify(before);
            if (rolledBack) throw new ConfirmedPreauthRollback();
            throw error;
          }
        },
      };
    } });
    const issue = vi.spyOn(store, "issue");
    const random = mode === "crypto" ? vi.spyOn(crypto, "getRandomValues").mockImplementationOnce(() => {
      calls.push("crypto");
      throw new Error(token);
    }) : undefined;
    try { await failed(await adapter(store).fetch(get(old))); } finally { random?.mockRestore(); }
    const started = !["crypto", "lookup", "prepare"].includes(mode);
    expect(calls).toEqual(["first-primary", ...(mode === "crypto" ? ["crypto"] : mode === "lookup" ? [] :
      ["first-primary"]), ...(started ? ["batch"] : [])]);
    expect(issue).toHaveBeenCalledTimes(mode === "crypto" || mode === "lookup" ? 0 : 1);
    if (issue.mock.calls.length) expect(await issue.mock.results[0].value).toEqual({
      status: mode === "prepare" ? "not-started" : mode === "rollback" ? "rolled-back" : "unknown",
    });
    expect(rolledBack).toBe(mode === "rollback");
    const after = await snapshot();
    if (mode === "lost" || mode === "malformed") {
      expect(after.preauth).toHaveLength(before.preauth.length + 1);
      expect(after).toEqual({ ...before, preauth: [...before.preauth, expect.objectContaining({
        token_hash: issue.mock.calls[0][0],
      })] });
    } else expect(after).toEqual(before);
  },
);
