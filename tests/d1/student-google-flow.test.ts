import { StudentGoogleProvider } from "../../src/application/student-google-provider";
import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, beforeEach, expect, it } from "vitest";
import { StudentGoogleFlow, type GoogleCommand } from "../../src/application/student-google-flow";
import { initialStudentAuthLimits } from "../../src/application/student-auth-rate";
import { createStudentPkceChallenge, hashStudentAuthToken } from "../../src/application/student-auth-primitives";
import { D1StudentSourceRate } from "../../src/infrastructure/d1-student-auth-rate";
import { ConfirmedGoogleRollback, D1StudentGoogleStore } from "../../src/infrastructure/d1-student-google-flow";

const db = env.AUTH_DB;
const sql = (q: string) => db.prepare(q);
const rows = async (table: string) => (await sql(`SELECT * FROM ${table} ORDER BY rowid`).all()).results;
const flows = () => rows("student_google_flows");
const events = () => rows("student_auth_rate_events");
const snapshot = async () => ({
  flows: await flows(), proofs: await rows("student_registration_proofs"), guards: await rows("command_guards"),
  browsers: await rows("student_auth_preauth"), invitations: await rows("student_invitations"),
});
const T = 400000;
const clock = "CAST(strftime('%s','now') AS INTEGER)";
const browser = { preauthHash: "a".repeat(64), platformIp: "2001:db8::1" };
const other = { ...browser, preauthHash: "b".repeat(64) };
const uri = "https://example.org/api/auth/student/google/callback";
const token = "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8";
const invitationHash = "ea866a757e4c38babfa8127cbe9a409d3e1f93a00ff1488ff735fcf917afffd0";
const invalid = { status: "not-started", code: "AUTH_FLOW_INVALID" };
const unknown = { status: "unknown", code: "SERVICE_UNAVAILABLE" };

beforeAll(async () => {
  await applyD1Migrations(db, [...env.RESERVATION_MIGRATIONS, ...env.PROVIDER_MIGRATIONS, ...env.AUTH_FLOW_MIGRATIONS]);
});

beforeEach(async () => {
  await db.batch(["student_registration_proofs", "student_google_flows", "student_invitations",
    "student_auth_preauth", "student_auth_rate_events"].map(table => sql("DELETE FROM " + table)));
  await db.batch([browser, other].map(b => sql("INSERT INTO student_auth_preauth VALUES (?,?,?)")
    .bind(b.preauthHash, T, T + 1800)));
});

function fixed(t = T) {
  return { withSession(constraint: "first-primary") {
    const session = db.withSession(constraint);
    return {
      prepare: (q: string) => session.prepare(q.replaceAll(clock, String(t))),
      batch: session.batch.bind(session),
    };
  } };
}
function service(t = T, limit = 30) {
  return new StudentGoogleFlow(new D1StudentSourceRate(fixed(t), { ...initialStudentAuthLimits, googleMinute: limit }),
    new D1StudentGoogleStore(fixed(t)), uri);
}
async function start(app = service(), invitation?: string) {
  const result = await app.start(browser, invitation);
  if (result.status !== "committed" || result.kind !== "start") throw new Error("start failed");
  return result;
}
async function invite(created: number, used: number | null = null, superseded: number | null = null) {
  await sql(`INSERT INTO student_invitations VALUES (?,'inv','student_invitation','a@example.org',?,?,?,?)`)
    .bind(invitationHash, created, created + 259200, used, superseded).run();
}

it.each([
  ["valid", T, null, null, invitationHash], ["inside", T - 259199, null, null, invitationHash],
  ["equal", T - 259200, null, null, null], ["future", T + 1, null, null, null],
  ["used", T - 2, T - 1, null, null], ["revoked", T - 2, null, T - 1, null],
  ["unknown", null, null, null, null],
] as const)("saves only a valid Invitation (%s) and the exact start values", async (_, created, used, revoked, expected) => {
  if (created !== null) await invite(created, used, revoked);
  const before = await snapshot();
  const result = await start(service(), token);
  const after = await snapshot();
  expect(after).toEqual({ ...before, flows: [{
    id: expect.any(String), preauth_hash: browser.preauthHash, purpose: "student_google_login",
    state_hash: await hashStudentAuthToken(result.state), nonce_hash: await hashStudentAuthToken(result.nonce),
    code_verifier: expect.any(String), redirect_uri: uri, invitation_hash: expected,
    created_at: T, expires_at: T + 600, claimed_at: null, consumed_at: null, superseded_at: null,
  }] });
  expect(await createStudentPkceChallenge(after.flows[0].code_verifier as string)).toBe(result.challenge);
});

async function history() {
  await sql("UPDATE student_auth_preauth SET created_at=?,expires_at=?").bind(T - 700, T + 1100).run();
  for (const [id, owner, claimed, consumed, superseded, created] of [
    ["done", browser, T - 3, T - 2, null, T - 10], ["other", other, null, null, null, T - 10],
    ["claimed", browser, T - 2, null, null, T - 10], ["expired", browser, null, null, null, T - 600],
    ["other-done", other, T - 4, T - 2, null, T - 10], ["old", browser, null, null, T - 5, T - 10],
  ] as const) {
    await sql(`INSERT INTO student_google_flows VALUES (?,?,'student_google_login',?,?,?,?,NULL,?,?,?,?,?)`)
      .bind(id, owner.preauthHash, (await flows()).length.toString().repeat(64), invitationHash,
        consumed || superseded ? null : token, uri, created, created + 600, claimed, consumed, superseded).run();
  }
  for (const b of [browser, other]) {
    await sql(`INSERT INTO student_registration_proofs VALUES (?,?,'student_google_login','iss','sub',
      'a@example.org','a@example.org',NULL,?,?)`).bind(b.preauthHash, b === browser ? "done" : "other-done", T - 2, T + 590).run();
  }
}

it("replaces pending and claimed together, preserving prior timestamps, consumed and other Browser rows", async () => {
  await history();
  const before = await snapshot();
  const s = await start();
  const after = await snapshot();
  expect(after).toEqual({ ...before, proofs: before.proofs.slice(1), flows: [
    ...before.flows.map(f => ["expired", "claimed"].includes(String(f.id))
      ? { ...f, superseded_at: T, code_verifier: null } : f),
    expect.objectContaining({ state_hash: await hashStudentAuthToken(s.state), invitation_hash: null }),
  ] });
});

it("shares the source budget across start, code and error and retains it on failure", async () => {
  const app = service(T, 3);
  const s = await start(app);
  const before = await snapshot();
  expect(await app.callback(other, "code", s.state)).toEqual(invalid);
  expect(await app.callback(browser, "error", token)).toEqual(invalid);
  for (const result of [await app.start(browser), await app.callback(browser, "code", s.state),
    await app.callback(browser, "error", s.state)]) expect(result).toEqual({ status: "limited", retryAfter: 60 });
  expect(await snapshot()).toEqual(before);
  expect(await events()).toEqual(Array(3).fill(expect.objectContaining({ bucket: "google_source", accepted_at: T,
    key_hash: "c7a36027e1603e12dbb9c66b3b811a5df944d95b1401dd5fcd4834d1e5ab3d1b" })));
});

it.each(["code", "error"] as const)("binds %s to Browser and state and commits exactly once", async kind => {
  const s = await start();
  await start(service(T + 1));
  const before = await snapshot();
  const app = service(T + 2);
  expect(await app.callback(browser, kind, s.state)).toEqual(invalid);
  expect(await app.callback(other, kind, token)).toEqual(invalid);
  expect(await snapshot()).toEqual(before);
  const valid = await start(app);
  const prior = await snapshot();
  const row = prior.flows.at(-1)!;
  expect(await app.callback(other, kind, valid.state)).toEqual(invalid);
  expect(await app.callback(browser, kind, token)).toEqual(invalid);
  expect(await snapshot()).toEqual(prior);
  const result = await service(T + 3).callback(browser, kind, valid.state);
  expect(result).toEqual(kind === "error" ? { status: "committed", kind } : {
    status: "committed", kind, id: row.id, nonceHash: row.nonce_hash, verifier: row.code_verifier, redirectUri: uri,
  });
  for (const replay of ["code", "error"] as const) {
    expect(await service(T + 4).callback(browser, replay, valid.state)).toEqual(invalid);
  }
  const claimed = { ...row, claimed_at: T + 3, code_verifier: kind === "error" ? null : row.code_verifier };
  expect(await snapshot()).toEqual({ ...prior, flows: [...prior.flows.slice(0, -1), claimed] });
  await start(service(T + 5));
  expect((await flows()).at(-2)).toEqual({ ...claimed, superseded_at: T + 5, code_verifier: null });
});

it.each(["code", "error"] as const)("serializes code versus %s and concurrent starts with D1 time", async kind => {
  await sql(`UPDATE student_auth_preauth SET created_at=${clock}, expires_at=${clock}+1800`).run();
  const app = new StudentGoogleFlow(new D1StudentSourceRate(db), new D1StudentGoogleStore(db), uri);
  const starts = await Promise.all([start(app), start(app)]);
  const saved = await flows();
  expect(saved).toHaveLength(2);
  expect(saved[0]).toMatchObject({ superseded_at: saved[1].created_at, code_verifier: null });
  expect(saved[1]).toMatchObject({ superseded_at: null, claimed_at: null });
  const hashes = await Promise.all(starts.map(s => hashStudentAuthToken(s.state)));
  expect(saved.map(f => f.state_hash).sort()).toEqual([...hashes].sort());
  const state = starts[hashes.indexOf(saved[1].state_hash as string)].state;
  const results = await Promise.all([app.callback(browser, "code", state), app.callback(browser, kind, state)]);
  const winners = results.filter(r => r.status === "committed");
  expect(winners).toHaveLength(1);
  const winner = winners[0];
  if (winner.status !== "committed") throw new Error();
  expect(await flows()).toEqual([saved[0], { ...saved[1], claimed_at: expect.any(Number),
    code_verifier: winner.kind === "code" ? saved[1].code_verifier : null }]);
  expect(await rows("command_guards")).toEqual([]);
});

it.each(["consumed", "expired", "preauth", "verifier", "uri"] as const)(
  "rejects %s without mutation", async mode => {
    const s = await start();
    if (mode === "consumed") await sql("UPDATE student_google_flows SET consumed_at = ?").bind(T).run();
    if (mode === "verifier") await sql("UPDATE student_google_flows SET code_verifier = 'bad'").run();
    if (mode === "uri") await sql("UPDATE student_google_flows SET redirect_uri = 'wrong'").run();
    if (mode === "preauth") await sql("UPDATE student_auth_preauth SET created_at=?,expires_at=?").bind(T - 1800, T).run();
    const before = await snapshot();
    const app = service(mode === "expired" ? T + 600 : T);
    if (mode === "preauth") expect(await app.start(browser)).toEqual(invalid);
    for (const kind of ["code", "error"] as const) {
      const result = await app.callback(browser, kind, s.state);
      expect(result).toEqual(["verifier", "uri"].includes(mode) ?
        { status: "not-started", code: "INTEGRITY_STATE_UNAVAILABLE" } : invalid);
    }
    expect(await snapshot()).toEqual(before);
  });

it.each(["id", "state", "insert", "old", "invitation", "preauth", "flow", "claim", "error", "nonce",
  "wrong-purpose", "unreadable", "unconfirmed"] as const)("rolls back the entire %s failure", async mode => {
  await history();
  if (mode === "preauth") {
    await sql("UPDATE student_auth_preauth SET created_at=?,expires_at=?").bind(T - 1799, T + 1).run();
  }
  await invite(mode === "invitation" ? T - 259199 : T);
  const isCallback = ["flow", "claim", "error", "nonce", "wrong-purpose"].includes(mode);
  const s = isCallback ? await start() : null;
  const before = await snapshot();
  const collision = before.flows[0];
  const finalTime = mode === "invitation" || mode === "preauth" ? T + 1 : mode === "flow" ? T + 600 : T;
  let reads = 0;
  let calls = 0;
  const store = new D1StudentGoogleStore({ withSession(constraint) {
    const primary = db.withSession(constraint);
    reads++;
    if (reads > 1 && mode === "unreadable") throw new Error();
    return {
      prepare(q) {
        const final = q.startsWith("UPDATE command_guards SET ok") && q.includes(clock);
        let query = q.replaceAll(clock, String(final || reads > 1 ? finalTime : T));
        if (mode === "id" || mode === "state" || mode === "invitation" || mode === "preauth" || mode === "flow") {
          return primary.prepare(query);
        }
        if (mode === "old") query = query.replace("SET superseded_at = ", "SET superseded_at = 1 + ");
        else if (mode === "nonce") query = query.replace("SET claimed_at =", "SET nonce_hash = lower(hex(zeroblob(32))), claimed_at =");
        else if (mode === "wrong-purpose" && q.startsWith("UPDATE command_guards")) {
          // The table itself rejects a foreign purpose. Make the initial predicate require one.
          query = query.replace("'student_google_login'", "'student_invitation'");
        } else if (mode === "claim" || mode === "error") {
          query = query.replace("SET claimed_at = ", "SET claimed_at = 1 + ");
        } else {
          query = query.replace("captured_at+600 FROM", "captured_at+601 FROM");
        }
        return primary.prepare(query);
      },
      async batch(plan) {
        calls++;
        try {
          return await primary.batch(plan);
        } catch (error) {
          // Test evidence only: certify the injected CHECK failure after full readback.
          if (mode !== "unconfirmed" && /CHECK/.test(String(error)) &&
              JSON.stringify(before) === JSON.stringify(await snapshot())) throw new ConfirmedGoogleRollback();
          throw error;
        }
      },
    };
  } });
  const command: GoogleCommand = s ? {
    kind: mode === "error" ? "error" : "code", preauthHash: browser.preauthHash,
    stateHash: await hashStudentAuthToken(s.state), redirectUri: uri,
  } : {
    kind: "start", id: mode === "id" ? String(collision.id) : "new", preauthHash: browser.preauthHash,
    redirectUri: uri, stateHash: mode === "state" ? String(collision.state_hash) : "c".repeat(64),
    nonceHash: "d".repeat(64), verifier: token, invitationHash,
  };
  const result = await store.execute(command);
  const code = mode === "unreadable" ? "SERVICE_UNAVAILABLE" :
    ["invitation", "preauth", "flow"].includes(mode) ? "AUTH_FLOW_INVALID" : "INTEGRITY_STATE_UNAVAILABLE";
  expect(result).toEqual(mode === "unconfirmed" ? unknown : { status: "rolled-back", code });
  expect([calls, reads]).toEqual([1, mode === "unconfirmed" ? 1 : 2]);
  expect(await snapshot()).toEqual(before);
});

it.each(["lost", "corrupt", "truncated", "rate"] as const)(
  "withholds secrets after %s response and never repeats a committed batch", async mode => {
    const s = await start();
    const before = await snapshot();
    const calls: string[] = [];
    const fault = { withSession(constraint: "first-primary") {
      const session = fixed(T + 1).withSession(constraint);
      calls.push(constraint);
      return {
        prepare: session.prepare,
        async batch(plan: Parameters<typeof session.batch>[0]) {
          calls.push("batch");
          const result = await session.batch(plan);
          if (mode === "lost" || mode === "rate") throw new Error(token);
          if (mode === "truncated") return result.slice(0, -1);
          result.at(-2)!.results = [{ id: "wrong", ok: 1 }];
          return result;
        },
      };
    } };
    const app = new StudentGoogleFlow(new D1StudentSourceRate(mode === "rate" ? fault : fixed(T + 1)),
      new D1StudentGoogleStore(mode === "rate" ? fixed(T + 1) : fault), uri);
    expect(await app.callback(browser, "code", s.state)).toEqual(unknown);
    expect(calls).toEqual(["first-primary", "batch"]);
    expect(await events()).toHaveLength(2);
    expect(await snapshot()).toEqual(mode === "rate" ? before :
      { ...before, flows: [{ ...before.flows[0], claimed_at: T + 1 }] });
  });

it("rejects a prepared claim when a new start commits between lookup and claim", async () => {
  const s = await start();
  const prior = await flows();
  let calls = 0;
  let replacement: Awaited<ReturnType<typeof start>> | undefined;
  const store = new D1StudentGoogleStore({ withSession(constraint) {
    const session = fixed(T + 1).withSession(constraint);
    return {
      prepare: session.prepare,
      async batch(plan) {
        calls++;
        replacement = await start(service(T + 1));
        const before = await snapshot();
        try {
          return await session.batch(plan);
        } catch (error) {
          if (/CHECK/.test(String(error)) && JSON.stringify(before) === JSON.stringify(await snapshot())) {
            throw new ConfirmedGoogleRollback();
          }
          throw error;
        }
      },
    };
  } });
  const app = new StudentGoogleFlow(new D1StudentSourceRate(fixed(T + 1)), store, uri);
  expect(await app.callback(browser, "code", s.state)).toEqual({ status: "rolled-back", code: "AUTH_FLOW_INVALID" });
  expect(calls).toBe(1);
  expect(await flows()).toEqual([{ ...prior[0], code_verifier: null, superseded_at: T + 1 },
    expect.objectContaining({ state_hash: await hashStudentAuthToken(replacement!.state), claimed_at: null })]);
  expect(await events()).toHaveLength(3);
  expect(await rows("command_guards")).toEqual([]);
});

it("leaves other flows and proofs alone on error", async () => {
  await history();
  const s = await start();
  const before = await snapshot();
  expect(await service(T + 1).callback(browser, "error", s.state)).toEqual({ status: "committed", kind: "error" });
  expect(await snapshot()).toEqual({ ...before, flows: [
    ...before.flows.slice(0, -1), { ...before.flows.at(-1), claimed_at: T + 1, code_verifier: null },
  ] });
});

it.each(["invalid", "lost", "rollback", "expired", "replacement", "other", "prepared"])(
  "isolates the claimed flow after exchange (%s)", async mode => {
    await history();
    const s = await start();
    const before = await snapshot();
    let exchanges = 0;
    let batches = 0;
    let reads = 0;
    let replacement;
    const store = new D1StudentGoogleStore({ withSession(constraint) {
      reads++;
      const session = fixed(T + (exchanges && mode === "expired" ? 600 : 1)).withSession(constraint);
      return {
        prepare: session.prepare,
        async batch(plan) {
          batches++;
          if (exchanges && mode === "rollback") {
            const prior = await snapshot();
            try {
              await session.batch([...plan, session.prepare("INSERT INTO command_guards VALUES ('bad',1,'{}',0)")]);
            } catch (error) {
              if (/CHECK/.test(String(error)) && JSON.stringify(prior) === JSON.stringify(await snapshot())) {
                throw new ConfirmedGoogleRollback();
              }
              throw error;
            }
            throw new Error();
          }
          const results = await session.batch(plan);
          if (exchanges && mode === "lost") throw new Error();
          return results;
        },
      };
    } });
    const app = new StudentGoogleProvider(new D1StudentSourceRate(fixed(T + 1)), store, {
      redirectUri: uri, authorization: () => "",
      async exchange() {
        exchanges++;
        if (mode === "replacement") {
          await start(service(T + 2));
          replacement = await snapshot();
        }
        if (mode === "prepared") return { identity: { issuer: "issuer", subject: "s",
          verifiedEmail: { email: "a@gmail.com", emailKey: "a@gmail.com" } } };
        return { code: "AUTH_FLOW_INVALID" };
      },
    });
    const result = await app.callback(mode === "other" ? other : browser, s.state, "code");
    expect(exchanges).toBe(mode === "other" ? 0 : 1);
    expect(batches).toBe(mode === "other" ? 0 : ["invalid", "lost", "rollback"].includes(mode) ? 2 : 1);
    expect(reads).toBe(mode === "rollback" ? 3 : ["other", "prepared"].includes(mode) ? 1 : 2);
    expect(await events()).toHaveLength(mode === "replacement" ? 3 : 2);
    if (mode === "prepared") expect(result.status).toBe("prepared");
    else expect(result).toEqual(mode === "lost" ? unknown :
      mode === "rollback" ? { status: "rolled-back", code: "INTEGRITY_STATE_UNAVAILABLE" } :
      mode === "invalid" ? { status: "terminated", code: "AUTH_FLOW_INVALID" } : invalid);
    const last = before.flows.at(-1)!;
    expect(await snapshot()).toEqual(mode === "other" ? before : replacement ?? {
      ...before, flows: [...before.flows.slice(0, -1), { ...last, claimed_at: T + 1,
        code_verifier: ["lost", "invalid"].includes(mode) ? null : last.code_verifier }],
    });
  });
