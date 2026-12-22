import { settings, signer } from "../integration/student-google-fixture";
import { StudentGoogleProvider } from "../../src/application/student-google-provider";
import { GoogleOidc } from "../../src/infrastructure/student-google-oidc";
import { D1StudentSourceRate } from "../../src/infrastructure/d1-student-auth-rate";
import { beforeAll, beforeEach, expect, it } from "vitest";
import { StudentMagicRegister, type MagicRegisterContext } from "../../src/application/student-magic-register";
import { D1StudentMagicRegisterStore } from "../../src/infrastructure/d1-student-magic-register";
import { D1StudentGoogleStore } from "../../src/infrastructure/d1-student-google-flow";
import { hashToken, token as state } from "../integration/student-session-fixture";
import { db, sql, T, clock, sender, browser, redirectUri, unknown, invalid, rows, snapshot, fixed, migrate, seed, issue } from "./magic-consume-fixture";

let bearer: string;
beforeAll(migrate);
beforeEach(async () => {
  await seed();
  await sql("UPDATE student_registration_settings SET mode='open'").run();
  bearer = await issue(email);
});
const email = "New+tag@Example.ORG";
const key = "New+tag@example.org";
const consume = (context: MagicRegisterContext = browser, token = bearer, t = T) =>
  new StudentMagicRegister(new D1StudentMagicRegisterStore(fixed(t))).consume(context, token);

it.each(["challenge", "browser", "invitation", "empty"])("stores only ownership proof (%s)", async kind => {
  let invitation = null;
  if (kind === "invitation") {
    const token = "B".repeat(42) + "A";
    invitation = await hashToken(token);
    await sql("INSERT INTO student_invitations VALUES (?,'second','student_invitation',?,?,?,NULL,NULL)")
      .bind(invitation, email, T, T + 259200).run();
    await sql("UPDATE student_registration_settings SET mode='invitation_only'").run();
    bearer = await issue("Invited@example.org", token);
    await sql("UPDATE student_invitations SET superseded_at=? WHERE token_hash=?").bind(T + 1, invitation).run();
  }
  if (kind === "browser") await sql("UPDATE student_auth_preauth SET created_at=?,expires_at=? WHERE token_hash=?")
    .bind(T - 1700, T + 100, browser.preauthHash).run();
  if (kind === "empty") {
    await sql("DELETE FROM student_registration_proofs WHERE preauth_hash=?").bind(browser.preauthHash).run();
    await sql("DELETE FROM student_google_flows WHERE preauth_hash=?").bind(browser.preauthHash).run();
  }
  await sql("UPDATE student_registration_settings SET mode='invitation_only'").run();
  const before = await snapshot();
  const expires = T + (kind === "browser" ? 100 : 900);
  const t = expires - 1;
  expect(await consume(browser, bearer, t)).toEqual({ status: "committed" });
  const hash = await hashToken(bearer);
  const after = await snapshot();
  expect(after).toEqual({ ...before,
    student_magic_challenges: before.student_magic_challenges.map(row =>
      row.token_hash === hash ? { ...row, consumed_at: t } : row),
    student_google_flows: before.student_google_flows.map(row => row.preauth_hash === browser.preauthHash
      ? { ...row, superseded_at: t, code_verifier: null } : row),
    student_registration_proofs: [before.student_registration_proofs[0], {
      preauth_hash: browser.preauthHash, source_flow_id: hash, source_purpose: "student_magic_register",
      issuer: null, subject: null, email: invitation ? "Invited@example.org" : email,
      email_key: invitation ? "Invited@example.org" : key, invitation_hash: invitation, created_at: t, expires_at: expires,
    }],
  });
  expect(await consume(sender, bearer, t)).toEqual(invalid);
  expect(await snapshot()).toEqual(after);
});

it.each([
  ["expired", "UPDATE student_magic_challenges SET created_at=399100,expires_at=400000"],
  ["future", "UPDATE student_magic_challenges SET created_at=400001,expires_at=400901"],
  ["used", "UPDATE student_magic_challenges SET consumed_at=400000"],
  ["superseded", "UPDATE student_magic_challenges SET superseded_at=400000"],
  ["login", "UPDATE student_magic_challenges SET purpose='student_magic_login',account_id='account'"],
  ["preauth", "UPDATE student_auth_preauth SET created_at=398200,expires_at=400000"],
  ["future browser", "UPDATE student_auth_preauth SET created_at=400001,expires_at=401801"],
  ["invalid key", "UPDATE student_magic_challenges SET email_key='bad'"],
  ["invalid email", "UPDATE student_magic_challenges SET email=' New+tag@Example.ORG'"],
  ["unknown", ""], ["malformed", ""], ["missing browser", ""],
])("rejects %s without partial writes", async (kind, mutation) => {
  if (mutation) await sql(mutation + (mutation.includes("magic_challenges") ? " WHERE consumed_at IS NULL" : "")).run();
  const before = await snapshot();
  const context = kind === "missing browser" ? { ...browser, preauthHash: "9".repeat(64) } : browser;
  const result = await consume(context, kind === "unknown" ? state : kind === "malformed" ? bearer + "=" : bearer);
  expect(result).toEqual(["invalid email", "invalid key"].includes(kind)
    ? { status: "not-started", code: "INTEGRITY_STATE_UNAVAILABLE" } : invalid);
  expect(await snapshot()).toEqual(before);
});

it("allows one competing Browser only", async () => {
  await db.batch([
    sql(`UPDATE student_auth_preauth SET created_at=${clock},expires_at=${clock}+1800`),
    sql(`UPDATE student_magic_challenges SET created_at=${clock},expires_at=${clock}+900 WHERE consumed_at IS NULL`),
  ]);
  const app = new StudentMagicRegister(new D1StudentMagicRegisterStore(db));
  const results = await Promise.all([app.consume(browser, bearer), app.consume(sender, bearer)]);
  expect(results.filter(r => r.status === "committed")).toHaveLength(1);
  expect([invalid, unknown]).toContainEqual(results.find(r => r.status !== "committed"));
  const challenge = (await rows("student_magic_challenges"))[2];
  const proofs = (await rows("student_registration_proofs")).filter(p => p.source_flow_id === challenge.token_hash);
  expect(proofs).toHaveLength(1);
  expect(proofs[0].created_at).toBe(challenge.consumed_at);
  expect(proofs[0].expires_at).toBe(challenge.expires_at);
  expect(await rows("command_guards")).toEqual([]);
});

it.each(["claim first", "consume first"])("prevents delayed Google completion (%s)", async order => {
  const callback = async () => new D1StudentGoogleStore(fixed()).execute({
    kind: "code", stateHash: await hashToken(state), preauthHash: browser.preauthHash, redirectUri,
  });
  const claim = order === "claim first" ? await callback() : null;
  if (order === "claim first") expect(claim).toMatchObject({ status: "committed", kind: "code" });
  expect((await consume()).status).toBe("committed");
  const after = await snapshot();
  expect(after.student_google_flows.map(r => r.superseded_at)).toEqual([null, T, T]);
  if (claim?.status === "committed" && claim.kind === "code") {
    expect(await new D1StudentGoogleStore(fixed()).execute({ kind: "terminate", id: claim.id,
      nonceHash: claim.nonceHash, verifier: claim.verifier, stateHash: await hashToken(state),
      preauthHash: browser.preauthHash, redirectUri })).toEqual(invalid);
  }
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
      if ((await consume()).status !== "committed") throw new Error("missing Magic Commit");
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

it.each(["initial", "final", "expiry", "browser expiry", "proof", "verifier", "insert", "saved", "consume", "late"])(
  "rolls back the whole batch on %s", async fault => {
    if (fault === "browser expiry") {
      await sql("UPDATE student_auth_preauth SET created_at=398201,expires_at=400001").run();
    }
    const before = await snapshot();
    let calls = 0;
    let rejected = false;
    const store = new D1StudentMagicRegisterStore({ withSession(constraint) {
      const session = fixed().withSession(constraint);
      return {
        prepare(q) {
          if (fault === "verifier") q = q.replace(",code_verifier=NULL", "");
          if (fault === "proof") q = q.replace("DELETE FROM student_registration_proofs WHERE", "DELETE FROM student_registration_proofs WHERE 0 AND");
          if (fault === "consume") q = q.replace("SET consumed_at=", "SET superseded_at=");
          if (fault === "insert") q = q.replace("m.purpose,NULL,NULL", "m.purpose,'bad',NULL");
          if (fault === "saved") q = q.replace("NULL,NULL,m.email,", "NULL,NULL,'bad',");
          if (q.includes("p.source_purpose=m.purpose")) {
            if (fault === "expiry") q = q.replaceAll(clock, String(T + 900));
            if (fault === "browser expiry") q = q.replaceAll(clock, String(T + 1));
          }
          return session.prepare(q);
        },
        async batch(plan) {
          calls++;
          const change = session.prepare("UPDATE student_magic_challenges SET email='New+tag@EXAMPLE.org' WHERE email_key=?").bind(key);
          if (fault === "initial") {
            plan.unshift(change);
            plan.splice(3, 0, session.prepare("UPDATE student_magic_challenges SET email=? WHERE email_key=?").bind(email, key));
          }
          // Keep proof and source mutually consistent to isolate the final candidate check.
          if (fault === "final") plan.splice(-3, 0, change,
            session.prepare("UPDATE student_registration_proofs SET email='New+tag@EXAMPLE.org' WHERE email_key=?").bind(key));
          if (fault === "late") plan.push(session.prepare("INSERT INTO students VALUES ('s','active',NULL)"));
          try { return await session.batch(plan); } catch (error) { rejected = true; throw error; }
        },
      };
    } });
    expect(await new StudentMagicRegister(store).consume(browser, bearer)).toEqual(unknown);
    expect([calls, rejected]).toEqual([1, true]);
    expect(await snapshot()).toEqual(before);
  });

it.each(["lost", "short", "failed", "removed", "id", "captured_at", "consumed_at", "source_flow_id",
  "source_purpose", "preauth_hash", "email", "email_key", "issuer", "subject", "invitation_hash",
  "created_at", "expires_at"])("withholds success after Commit (%s)", async fault => {
  let batches = 0;
  let primary = 0;
  const before = await snapshot();
  const store = new D1StudentMagicRegisterStore({ withSession(constraint) {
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
  expect(await new StudentMagicRegister(store).consume(browser, bearer)).toEqual(unknown);
  expect([primary, batches]).toEqual([1, 1]);
  const after = await snapshot();
  expect(after.student_registration_proofs[1].source_flow_id).toBe(await hashToken(bearer));
  expect(after.student_magic_challenges[2].consumed_at).toBe(T);
  expect(after.student_auth_preauth).toEqual(before.student_auth_preauth);
  expect(after.command_guards).toEqual([]);
});

it.each([false, true])("rejects signed third-party email before binding (bound=%s)", async bound => {
  const fixture = await signer();
  const { issuer } = settings;
  if (bound) await sql("INSERT INTO student_google_bindings VALUES ('account',?,'student')").bind(issuer).run();
  try {
    const now = Math.floor(Date.now() / 1000);
    const id_token = await fixture.sign({ alg: "RS256", kid: "key" }, { iss: issuer, sub: "student",
      email: "User+tag@example.org", email_verified: true, nonce: state, aud: settings.clientId, iat: now, exp: now + 600 });
    await sql("UPDATE student_google_flows SET nonce_hash=? WHERE id='flow1'").bind(await hashToken(state)).run();
    const before = await snapshot();
    const bindings = await rows("student_google_bindings");
    const calls: string[] = [];
    const adapter = new GoogleOidc({ ...settings, redirectUri }, async url => {
      calls.push(String(url));
      return Response.json(url === settings.tokenEndpoint ? { id_token } : { keys: [{ ...fixture.key, kid: "key" }] });
    });
    const app = new StudentGoogleProvider(new D1StudentSourceRate(fixed()), new D1StudentGoogleStore(fixed()), adapter,
      { async execute() { throw new Error("unexpected consume"); } });
    expect(await app.callback({ ...sender, preauthHash: browser.preauthHash }, state, "code")).toEqual({
      status: "terminated", code: "AUTH_FLOW_INVALID",
    });
    expect(calls).toEqual([settings.tokenEndpoint, settings.keysEndpoint]);
    expect(await rows("student_google_bindings")).toEqual(bindings);
    const after = await snapshot();
    expect(after.student_auth_rate_events).toHaveLength(before.student_auth_rate_events.length + 1);
    expect(after).toEqual({ ...before, student_auth_rate_events: after.student_auth_rate_events,
      student_google_flows: before.student_google_flows.map(row =>
        row.id === "flow1" ? { ...row, claimed_at: T, code_verifier: null } : row) });
  } finally {
    if (bound) await sql("DELETE FROM student_google_bindings WHERE issuer=? AND subject='student'").bind(issuer).run();
  }
});
