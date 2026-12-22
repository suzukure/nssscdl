import { beforeAll, beforeEach, expect, it } from "vitest";
import { StudentGoogleProvider } from "../../src/application/student-google-provider";
import { hashStudentAuthToken } from "../../src/application/student-auth-primitives";
import { StudentGoogleFlow } from "../../src/application/student-google-flow";
import { StudentMagicRegister } from "../../src/application/student-magic-register";
import { D1StudentSourceRate } from "../../src/infrastructure/d1-student-auth-rate";
import { D1StudentGoogleConsumeStore } from "../../src/infrastructure/d1-student-google-consume";
import { ConfirmedGoogleRollback, D1StudentGoogleStore } from "../../src/infrastructure/d1-student-google-flow";
import { D1StudentMagicRegisterStore } from "../../src/infrastructure/d1-student-magic-register";
import { browser, clock, db, fixed, issue, migrate, redirectUri, rows, seed, sender, snapshot, sql, T, unknown } from "./magic-consume-fixture";
import { token } from "../integration/student-session-fixture";

const current = { ...sender, preauthHash: browser.preauthHash };
const address = "Google@gmail.com";
const issuer = "issuer";
const subject = "subject";
const preauth = (r: Record<string, unknown>) => r.preauth_hash === browser.preauthHash;
const readback = async () => ({ ...await snapshot(), bindings: await rows("student_google_bindings") });

beforeAll(migrate);
beforeEach(async () => {
  await sql("DELETE FROM student_google_bindings").run();
  await seed();
});

function flow() {
  return new StudentGoogleFlow(new D1StudentSourceRate(fixed()), new D1StudentGoogleStore(fixed()), redirectUri);
}
async function start(invitation?: string) {
  const s = await flow().start(current, invitation);
  if (s.status !== "committed" || s.kind !== "start") throw new Error("start failed");
  return s;
}
function app(onExchange?: () => Promise<void>, consume = new D1StudentGoogleConsumeStore(fixed()),
  claims = new D1StudentGoogleStore(fixed())) {
  let exchanges = 0;
  const provider = new StudentGoogleProvider(new D1StudentSourceRate(fixed()), claims, {
    redirectUri, authorization: () => "",
    async exchange() {
      exchanges++;
      await onExchange?.();
      return { identity: { issuer, subject, verifiedEmail: { email: address, emailKey: address } } };
    },
  }, consume);
  return { provider, exchanges: () => exchanges };
}
const linkContact = () => sql("UPDATE student_contacts SET email=?,email_key=? WHERE student_id='s'")
  .bind(address, address).run();
const bind = () => sql("INSERT INTO student_google_bindings VALUES ('account',?,?)").bind(issuer, subject).run();
async function issueMagicRegistration() {
  await sql("UPDATE student_registration_settings SET mode='open'").run();
  return issue("new@example.org");
}
const sourceRow = async (state: string) => {
  const hash = await hashStudentAuthToken(state);
  const row = (await rows("student_google_flows")).find(r => r.state_hash === hash);
  if (!row) throw new Error("source missing");
  return row;
};

it.each(["bound", "different student", "link", "revoked"] as const)(
  "resolves %s with exact Session and Browser readback", async mode => {
    if (mode !== "link") await bind();
    if (mode === "link") {
      await linkContact();
      await sql("UPDATE student_registration_settings SET mode='open'").run();
    }
    if (mode === "revoked") await sql("UPDATE student_sessions SET revoked_at=2 WHERE id='old'").run();
    if (mode === "different student") {
      await sql("INSERT INTO student_contacts VALUES ('other','Other',?,?,1)").bind(address, address).run();
    }
    const s = await start();
    const before = await readback();
    const { provider, exchanges } = app();
    const result = await provider.callback(current, s.state, "private", browser.oldSession);
    if (result.status !== "committed" || result.kind !== "login") throw new Error(JSON.stringify(result));
    expect(result.expiresAt).toBe(T + 2592000);
    const after = await readback();
    expect(after.student_auth_rate_events).toHaveLength(before.student_auth_rate_events.length + 1);
    expect(after).toEqual({ ...before,
      student_auth_rate_events: after.student_auth_rate_events,
      student_registration_proofs: before.student_registration_proofs.filter(r => !preauth(r)),
      student_google_flows: before.student_google_flows.filter(r => !preauth(r)),
      student_auth_preauth: before.student_auth_preauth.filter(r => r.token_hash !== browser.preauthHash),
      student_sessions: [
        ...before.student_sessions.map(r => r.id === "old" ? { ...r, revoked_at: mode === "revoked" ? 2 : T } : r),
        { id: expect.any(String), account_id: "account", role_scope: "student", token_hash: await hashStudentAuthToken(result.token),
          created_at: T, expires_at: T + 2592000, revoked_at: null },
      ],
      bindings: [{ issuer, subject, account_id: "account" }],
    });
    expect(await provider.callback(current, s.state, "private")).toEqual({ status: "not-started", code: "AUTH_FLOW_INVALID" });
    expect(exchanges()).toBe(1);
  });

it.each([false, true])("stores only a Google proof and its consumed source (short pre-auth=%s)", async short => {
  if (short) await sql("UPDATE student_auth_preauth SET created_at=?,expires_at=? WHERE token_hash=?")
    .bind(T - 1780, T + 20, browser.preauthHash).run();
  await sql("UPDATE student_invitations SET token_hash=?").bind(await hashStudentAuthToken(token)).run();
  const s = await start(token);
  const source = await sourceRow(s.state);
  const before = await readback();
  const { provider, exchanges } = app();
  expect(await provider.callback(sender, s.state, "private")).toEqual({ status: "not-started", code: "AUTH_FLOW_INVALID" });
  expect(await provider.callback(current, s.state, "private", browser.oldSession)).toEqual({ status: "committed", kind: "proof" });
  const after = await readback();
  expect(exchanges()).toBe(1);
  expect(after.student_auth_rate_events).toHaveLength(before.student_auth_rate_events.length + 2);
  expect(after).toEqual({ ...before, student_auth_rate_events: after.student_auth_rate_events,
    student_google_flows: before.student_google_flows.map(r => r.id === source.id
      ? { ...r, claimed_at: T, consumed_at: T, code_verifier: null } : r),
    student_registration_proofs: [...before.student_registration_proofs.filter(r => !preauth(r)), {
      preauth_hash: browser.preauthHash, source_flow_id: source.id, source_purpose: "student_google_login",
      issuer, subject, email: address, email_key: address, invitation_hash: await hashStudentAuthToken(token),
      created_at: T, expires_at: T + (short ? 20 : 600),
    }],
  });
});

it("replaces the Browser proof and closes another unfinished flow without superseding its consumed source", async () => {
  const before = await readback();
  expect(await app().provider.callback(current, token, "private")).toEqual({ status: "committed", kind: "proof" });
  const after = await readback();
  expect(after.student_auth_rate_events).toHaveLength(before.student_auth_rate_events.length + 1);
  expect(after).toEqual({ ...before, student_auth_rate_events: after.student_auth_rate_events,
    student_google_flows: before.student_google_flows.map(r =>
      r.id === "flow1" ? { ...r, claimed_at: T, consumed_at: T, code_verifier: null } :
        r.id === "claimed" ? { ...r, superseded_at: T, code_verifier: null } : r),
    student_registration_proofs: [...before.student_registration_proofs.filter(r => !preauth(r)), {
      preauth_hash: browser.preauthHash, source_flow_id: "flow1", source_purpose: "student_google_login",
      issuer, subject, email: address, email_key: address, invitation_hash: null, created_at: T, expires_at: T + 600,
    }],
  });
});

it.each(["suspended", "deleted", "missing access"] as const)(
  "refuses unusable binding (%s) and erases only its claim", async mode => {
    await bind();
    await sql("INSERT INTO student_contacts VALUES ('other','Other',?,?,1)").bind(address, address).run();
    if (mode === "suspended") await sql("UPDATE student_security_access SET access_state='suspended' WHERE student_id='s'").run();
    if (mode === "deleted") await sql("UPDATE students SET lifecycle='deleted',deleted_at=1 WHERE id='s'").run();
    if (mode === "missing access") await sql("DELETE FROM student_security_access WHERE student_id='s'").run();
    const s = await start();
    const source = await sourceRow(s.state);
    const before = await readback();
    const code = mode === "missing access" ? "INTEGRITY_STATE_UNAVAILABLE" : "AUTH_FLOW_INVALID";
    const failure = { status: "not-started", code };
    expect(await app().provider.callback(current, s.state, "private")).toEqual({ ...failure, consumeFailure: failure });
    const after = await readback();
    expect(after.student_auth_rate_events).toHaveLength(before.student_auth_rate_events.length + 1);
    expect(after).toEqual({ ...before, student_auth_rate_events: after.student_auth_rate_events,
      student_google_flows: before.student_google_flows.map(r => r.id === source.id
        ? { ...r, claimed_at: T, code_verifier: null } : r),
    });
  });

it.each(["start", "Magic", "stale claim"] as const)("fails closed after %s while Provider is in flight", async mode => {
  const magic = mode === "Magic" ? await issueMagicRegistration() : null;
  const s = await start();
  const source = await sourceRow(s.state);
  if (mode === "stale claim") await sql("UPDATE student_google_flows SET created_at=?,expires_at=? WHERE id=?")
    .bind(T - 2, T + 598, source.id).run();
  let afterRace: Awaited<ReturnType<typeof readback>> | undefined;
  const { provider, exchanges } = app(async () => {
    if (mode === "start") await start();
    if (mode === "stale claim") await sql("UPDATE student_google_flows SET claimed_at=? WHERE id=?").bind(T - 1, source.id).run();
    if (magic) {
      const register = new StudentMagicRegister(new D1StudentMagicRegisterStore(fixed()));
      expect(await register.consume(current, magic)).toEqual({ status: "committed" });
    }
    afterRace = await readback();
  });
  const failure = { status: "not-started", code: mode === "stale claim" ? "INTEGRITY_STATE_UNAVAILABLE" : "AUTH_FLOW_INVALID" };
  expect(await provider.callback(current, s.state, "private")).toEqual({ ...failure, consumeFailure: failure });
  expect(await readback()).toEqual(afterRace);
  expect(exchanges()).toBe(1);
});

it.each(["start", "Magic", "binding", "contact", "suspend", "delete", "expiry", "rollback", "lost"] as const)(
  "handles %s at final batch and keeps failure boundaries distinct", async mode => {
    if (["contact", "suspend", "delete"].includes(mode)) await linkContact();
    const magic = mode === "Magic" ? await issueMagicRegistration() : null;
    const s = await start();
    const source = await sourceRow(s.state);
    let beforeBatch: Awaited<ReturnType<typeof readback>> | undefined;
    let batches = 0;
    let reads = 0;
    const consume = new D1StudentGoogleConsumeStore({ withSession(constraint) {
      reads++;
      const primary = db.withSession(constraint);
      return {
        prepare(q) {
          const final = q.includes("command_guards SET ok") && q.includes(" < min(?,?)");
          const expire = mode === "expiry" && (final || reads > 1);
          return primary.prepare(q.replaceAll(clock, String(expire ? T + 600 : T)));
        },
        async batch(plan) {
          batches++;
          if (mode === "start") await start();
          if (magic) {
            const register = new StudentMagicRegister(new D1StudentMagicRegisterStore(fixed()));
            expect(await register.consume(current, magic)).toEqual({ status: "committed" });
          }
          if (mode === "binding") await bind();
          if (mode === "contact") await sql("UPDATE student_contacts SET email='x@gmail.com',email_key='x@gmail.com'").run();
          if (mode === "suspend") await sql("UPDATE student_security_access SET access_state='suspended' WHERE student_id='s'").run();
          if (mode === "delete") await sql("UPDATE students SET lifecycle='deleted',deleted_at=1 WHERE id='s'").run();
          beforeBatch = await readback();
          if (mode === "rollback") plan.push(primary.prepare("INSERT INTO command_guards VALUES ('bad',1,'{}',0)"));
          let results;
          try { results = await primary.batch(plan); }
          catch (error) {
            if (/CHECK/.test(String(error)) && JSON.stringify(await readback()) === JSON.stringify(beforeBatch)) {
              throw new ConfirmedGoogleRollback();
            }
            throw error;
          }
          if (mode === "lost") throw new Error("acknowledgment lost");
          return results;
        },
      };
    } });
    let claimReads = 0;
    let claimBatches = 0;
    const claims = new D1StudentGoogleStore({ withSession(constraint) {
      claimReads++;
      const active = fixed(mode === "expiry" && claimReads > 1 ? T + 600 : T).withSession(constraint);
      return { prepare: active.prepare, async batch(plan) { claimBatches++; return active.batch(plan); } };
    } });
    const { provider, exchanges } = app(undefined, consume, claims);
    const result = await provider.callback(current, s.state, "private");
    const disqualified = ["expiry", "start", "Magic"].includes(mode);
    expect([exchanges(), batches, reads, claimReads, claimBatches]).toEqual(mode === "lost" ? [1, 1, 1, 1, 1] :
      [1, 1, 2, 2, disqualified ? 1 : 2]);
    if (mode === "lost") {
      expect(result).toEqual(unknown);
      expect(await sourceRow(s.state)).toMatchObject({ consumed_at: T, code_verifier: null });
      expect((await rows("student_registration_proofs")).find(preauth)).toMatchObject({ source_flow_id: source.id });
      expect(await rows("command_guards")).toEqual([]);
      return;
    }
    const consumeFailure = { status: "rolled-back",
      code: mode === "rollback" ? "INTEGRITY_STATE_UNAVAILABLE" : "AUTH_FLOW_INVALID" };
    expect(result).toEqual({ ...consumeFailure, status: disqualified ? "not-started" : "rolled-back", consumeFailure });
    expect(await readback()).toEqual({ ...beforeBatch,
      student_google_flows: beforeBatch!.student_google_flows.map(r => r.id === source.id && !disqualified
        ? { ...r, code_verifier: null } : r),
    });
  });

it.each(["rollback", "lost"] as const)("handles final batch %s while linking and replacing the old Session", async mode => {
  await linkContact();
  const source = await sourceRow(token);
  const before = await readback();
  expect(before.bindings).toEqual([]);
  expect(before.student_contacts).toMatchObject([{ student_id: "s", email: address, email_key: address, verified_at: 1 }]);
  expect(source).toMatchObject({ id: "flow1", claimed_at: null, consumed_at: null, code_verifier: expect.any(String) });
  expect(before.student_sessions.find(r => r.id === browser.oldSession.id))
    .toMatchObject({ token_hash: browser.oldSession.tokenHash, revoked_at: null });
  expect(before.student_registration_proofs.filter(preauth)).toHaveLength(1);
  expect(before.student_google_flows.filter(preauth)).toHaveLength(2);
  expect(before.command_guards).toEqual([]);

  let beforeBatch: Awaited<ReturnType<typeof readback>> | undefined;
  let consumeReads = 0;
  let consumeBatches = 0;
  const consume = new D1StudentGoogleConsumeStore({ withSession(constraint) {
    consumeReads++;
    const primary = fixed().withSession(constraint);
    return {
      prepare: primary.prepare,
      async batch(plan) {
        consumeBatches++;
        beforeBatch = await readback();
        if (mode === "rollback") {
          // This CHECK is distinct from the plan's command_guards CHECK.
          const reject = primary.prepare("INSERT INTO student_registration_settings VALUES (2,'open')");
          await expect(primary.batch([...plan, reject])).rejects.toThrow(/CHECK constraint failed: id = 1/);
          expect(await readback()).toEqual(beforeBatch);
          throw new ConfirmedGoogleRollback();
        }
        await primary.batch(plan);
        throw new Error("acknowledgment lost");
      },
    };
  } });
  let claimReads = 0;
  let claimBatches = 0;
  const claims = new D1StudentGoogleStore({ withSession(constraint) {
    claimReads++;
    const primary = fixed().withSession(constraint);
    return { prepare: primary.prepare, async batch(plan) { claimBatches++; return primary.batch(plan); } };
  } });
  const { provider, exchanges } = app(undefined, consume, claims);
  const result = await provider.callback(current, token, "private", browser.oldSession);
  const consumeFailure = { status: "rolled-back", code: "INTEGRITY_STATE_UNAVAILABLE" };
  expect(result).toEqual(mode === "rollback" ? { ...consumeFailure, consumeFailure } : unknown);
  expect([exchanges(), consumeBatches, consumeReads, claimBatches, claimReads])
    .toEqual(mode === "rollback" ? [1, 1, 2, 2, 2] : [1, 1, 1, 1, 1]);

  if (!beforeBatch) throw new Error("final batch missing");
  expect(beforeBatch).toEqual({ ...before,
    student_google_flows: before.student_google_flows.map(r => r.id === source.id ? { ...r, claimed_at: T } : r),
    student_auth_rate_events: [...before.student_auth_rate_events, {
      id: expect.any(String), bucket: "google_source", key_hash: expect.stringMatching(/^[0-9a-f]{64}$/), accepted_at: T,
    }],
  });
  const after = await readback();
  if (mode === "rollback") {
    expect(after).toEqual({ ...beforeBatch,
      student_google_flows: beforeBatch.student_google_flows.map(r => r.id === source.id
        ? { ...r, code_verifier: null } : r),
    });
    return;
  }
  const [issued, ...extra] = after.student_sessions.filter(row => !before.student_sessions.some(old => old.id === row.id));
  expect(extra).toEqual([]);
  expect(issued).toBeDefined();
  expect(before.student_sessions.some(row => row.token_hash === issued.token_hash)).toBe(false);
  expect(after).toEqual({ ...beforeBatch,
    bindings: [{ account_id: "account", issuer, subject }],
    student_registration_proofs: beforeBatch.student_registration_proofs.filter(r => !preauth(r)),
    student_google_flows: beforeBatch.student_google_flows.filter(r => !preauth(r)),
    student_auth_preauth: beforeBatch.student_auth_preauth.filter(r => r.token_hash !== browser.preauthHash),
    student_sessions: [
      ...beforeBatch.student_sessions.map(r => r.id === browser.oldSession.id ? { ...r, revoked_at: T } : r),
      { id: expect.any(String), token_hash: expect.stringMatching(/^[0-9a-f]{64}$/), account_id: "account",
        role_scope: "student", created_at: T, expires_at: T + 2592000, revoked_at: null },
    ],
  });
});

it.each(["rollback", "lost", "expiry"] as const)("handles verifier erasure %s after a known consume failure", async mode => {
  await bind();
  await sql("DELETE FROM student_security_access WHERE student_id='s'").run();
  const s = await start();
  const source = await sourceRow(s.state);
  let sessions = 0;
  let batches = 0;
  let beforeErase: Awaited<ReturnType<typeof readback>> | undefined;
  const claims = new D1StudentGoogleStore({ withSession(constraint) {
    sessions++;
    const primary = db.withSession(constraint);
    return {
      prepare(q) {
        const final = q.startsWith("UPDATE command_guards SET ok") && q.includes("changes() = 1");
        return primary.prepare(q.replaceAll(clock, String(mode === "expiry" && sessions > 1 && (final || sessions > 2)
          ? T + 600 : T)));
      },
      async batch(plan) {
        batches++;
        if (batches === 1) return primary.batch(plan);
        beforeErase = await readback();
        if (mode === "rollback") plan.push(primary.prepare("INSERT INTO command_guards VALUES ('bad',1,'{}',0)"));
        try { await primary.batch(plan); }
        catch (error) {
          if (/CHECK/.test(String(error)) && JSON.stringify(await readback()) === JSON.stringify(beforeErase)) {
            throw new ConfirmedGoogleRollback();
          }
          throw error;
        }
        throw new Error("acknowledgment lost");
      },
    };
  } });
  const { provider, exchanges } = app(undefined, undefined, claims);
  const consumeFailure = { status: "not-started", code: "INTEGRITY_STATE_UNAVAILABLE" };
  expect(await provider.callback(current, s.state, "private")).toEqual({
    status: mode === "lost" ? "unknown" : "rolled-back",
    code: mode === "lost" ? "SERVICE_UNAVAILABLE" : mode === "expiry" ? "AUTH_FLOW_INVALID" : "INTEGRITY_STATE_UNAVAILABLE",
    consumeFailure,
  });
  expect([exchanges(), batches, sessions]).toEqual([1, 2, mode === "lost" ? 2 : 3]);
  expect(await readback()).toEqual({ ...beforeErase, student_google_flows: beforeErase!.student_google_flows.map(r =>
    r.id === source.id && mode === "lost" ? { ...r, code_verifier: null } : r) });
});
