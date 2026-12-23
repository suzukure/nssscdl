import { beforeAll, beforeEach, expect, it } from "vitest";
import { hashStudentAuthToken } from "../../src/application/student-auth-primitives";
import { StudentGoogleFlow } from "../../src/application/student-google-flow";
import { StudentGoogleProvider } from "../../src/application/student-google-provider";
import { StudentMagicRegister } from "../../src/application/student-magic-register";
import { StudentRegistrationConfirm } from "../../src/application/student-registration-confirm";
import { D1StudentAccessGuard } from "../../src/infrastructure/d1-student-access-guard";
import { D1StudentSourceRate } from "../../src/infrastructure/d1-student-auth-rate";
import { D1StudentGoogleConsumeStore } from "../../src/infrastructure/d1-student-google-consume";
import { D1StudentGoogleStore, type GoogleD1 } from "../../src/infrastructure/d1-student-google-flow";
import { D1StudentMagicRegisterStore } from "../../src/infrastructure/d1-student-magic-register";
import { ConfirmedRegistrationRollback, D1StudentRegistrationStore } from "../../src/infrastructure/d1-student-registration-confirm";
import { request, token } from "../integration/student-session-fixture";
import { browser, clock, db, fixed, invalid, issue, migrate, redirectUri, rows, seed, sender, snapshot, sql, T, unknown } from "./magic-consume-fixture";

const email = "Verified+student@gmail.com";
const issuer = "issuer";
const subject = "subject";
const name = "生徒 𠮷";
const confirmAt = T + 1;
type Source = "google" | "magic";
const secondBrowser = { preauthHash: sender.preauthHash, oldSession: null };
type Browser = typeof browser | typeof secondBrowser;
type Primary = ReturnType<GoogleD1["withSession"]>;
type Plan = Parameters<Primary["batch"]>[0];
const readback = async () => ({ ...await snapshot(), bindings: await rows("student_google_bindings") });
const belongs = (r: Record<string, unknown>) => r.preauth_hash === browser.preauthHash;
const confirm = (database: GoogleD1 = fixed(confirmAt), context: Browser = browser) =>
  new StudentRegistrationConfirm(new D1StudentRegistrationStore(database)).confirm(context, " " + name + " ");
const registrationMode = (mode: "open" | "invitation_only") =>
  sql("UPDATE student_registration_settings SET mode=?").bind(mode).run();
const bind = (account = "account") =>
  sql("INSERT INTO student_google_bindings VALUES (?,?,?)").bind(account, issuer, subject).run();
const contact = (student = "s", address = email) =>
  sql("UPDATE student_contacts SET email=?,email_key=? WHERE student_id=?").bind(address, address, student).run();

async function proof(source: Source, { context = browser as Browser, address = email, invitation = true } = {}) {
  const sourceDb = fixed();
  const invitationToken = invitation ? token : undefined;
  if (source === "magic") {
    const link = await issue(address, invitationToken);
    const application = new StudentMagicRegister(new D1StudentMagicRegisterStore(sourceDb));
    expect(await application.consume(context, link)).toEqual({ status: "committed" });
  } else {
    const rate = new D1StudentSourceRate(sourceDb);
    const flows = new D1StudentGoogleStore(sourceDb);
    const flow = new StudentGoogleFlow(rate, flows, redirectUri);
    const current = { preauthHash: context.preauthHash, platformIp: context === browser ? "2001:db8::2" : "2001:db8::3" };
    const started = await flow.start(current, invitationToken);
    if (started.status !== "committed" || started.kind !== "start") throw new Error("Google start missing");
    const provider = new StudentGoogleProvider(rate, flows, {
      redirectUri, authorization: () => "",
      exchange: async () => ({ identity: { issuer, subject, verifiedEmail: { email: address, emailKey: address } } }),
    }, new D1StudentGoogleConsumeStore(sourceDb));
    expect(await provider.callback(current, started.state, "fixture-code")).toEqual({ status: "committed", kind: "proof" });
  }
  const saved = (await rows("student_registration_proofs")).find(row => row.preauth_hash === context.preauthHash);
  if (!saved || saved.email !== address || saved.invitation_hash !== (invitation ? await hashStudentAuthToken(token) : null))
    throw new Error("proof/source pairing missing");
  return saved;
}

beforeAll(migrate);
beforeEach(async () => {
  await sql("DELETE FROM student_google_bindings").run();
  await seed();
  await sql("UPDATE student_invitations SET token_hash=?").bind(await hashStudentAuthToken(token)).run();
});

it.each([
  ["google", "open"], ["google", "invitation_only"], ["magic", "open"], ["magic", "invitation_only"],
] as const)("connects real %s proof to new registration in %s mode", async (source, mode) => {
  const original = await proof(source);
  expect(original.expires_at).toBe(T + (source === "google" ? 600 : 900));
  await registrationMode(mode);
  if (mode === "open") await sql("UPDATE student_invitations SET superseded_at=?").bind(T).run();
  const before = await readback();
  const result = await confirm();
  if (result.status !== "committed") throw new Error(JSON.stringify(result));
  const after = await readback();
  const student = after.students.find(r => r.id !== "s" && r.id !== "other");
  const account = after.student_accounts.find(r => r.student_id === student?.id);
  expect(student?.id).toEqual(expect.any(String));
  expect(account?.id).toEqual(expect.any(String));
  expect(account?.id).not.toBe(student?.id);
  const session = after.student_sessions.at(-1);
  const hash = await hashStudentAuthToken(result.token);
  expect(after).toEqual({ ...before,
    students: [...before.students, { id: student?.id, lifecycle: "active", deleted_at: null }],
    student_accounts: [...before.student_accounts, { id: account?.id, student_id: student?.id, role_scope: "student" }],
    student_security_access: [...before.student_security_access,
      { student_id: student?.id, access_state: "active", updated_at: confirmAt }],
    student_contacts: [...before.student_contacts, { student_id: student?.id, name, email, email_key: email, verified_at: confirmAt }],
    bindings: source === "google" ? [{ account_id: account?.id, issuer, subject }] : [],
    student_invitations: before.student_invitations.map(r => mode === "open" ? r : { ...r, consumed_at: confirmAt }),
    student_registration_proofs: before.student_registration_proofs.filter(r => !belongs(r)),
    student_google_flows: before.student_google_flows.filter(r => !belongs(r)),
    student_auth_preauth: before.student_auth_preauth.filter(r => r.token_hash !== browser.preauthHash),
    student_sessions: [...before.student_sessions.map(r => r.id === "old" ? { ...r, revoked_at: confirmAt } : r),
      { id: expect.any(String), account_id: account?.id, role_scope: "student", token_hash: hash,
        created_at: confirmAt, expires_at: confirmAt + 2592000, revoked_at: null }],
  });
  expect(result.expiresAt).toBe(confirmAt + 2592000);
  expect(hash).not.toBe(browser.preauthHash);
  expect(await new D1StudentAccessGuard(fixed(confirmAt)).resolve(request(`__Host-student_session=${result.token}`)))
    .toEqual({ status: "authenticated", context: { sessionId: session?.id, tokenHash: hash, studentId: student?.id } });
  expect(await confirm()).toEqual(invalid);
  expect(await readback()).toEqual(after);
});

it.each(["magic", "link", "stable", "stable over other email"] as const)("uses existing Account for %s", async branch => {
  await proof(branch === "magic" ? "magic" : "google");
  if (branch === "stable" || branch === "stable over other email") await bind();
  if (branch === "stable over other email")
    await sql("INSERT INTO student_contacts VALUES ('other','Other',?,?,1)").bind(email, email).run();
  if (branch === "magic" || branch === "link") await contact();
  await sql("DELETE FROM student_registration_settings").run();
  await sql("UPDATE student_sessions SET revoked_at=2 WHERE id='old'").run();
  const before = await readback();
  const result = await confirm();
  if (result.status !== "committed") throw new Error(JSON.stringify(result));
  expect(await readback()).toEqual({ ...before,
    bindings: branch === "link" ? [{ account_id: "account", issuer, subject }] : before.bindings,
    student_registration_proofs: before.student_registration_proofs.filter(r => !belongs(r)),
    student_google_flows: before.student_google_flows.filter(r => !belongs(r)),
    student_auth_preauth: before.student_auth_preauth.filter(r => r.token_hash !== browser.preauthHash),
    student_sessions: [...before.student_sessions,
      { id: expect.any(String), account_id: "account", role_scope: "student", token_hash: await hashStudentAuthToken(result.token),
        created_at: confirmAt, expires_at: confirmAt + 2592000, revoked_at: null }],
  });
});

it.each([
  ["missing mode", "INTEGRITY_STATE_UNAVAILABLE", "DELETE FROM student_registration_settings"],
  ["used Invitation", "AUTH_FLOW_INVALID", `UPDATE student_invitations SET consumed_at=${T}`],
  ["superseded Invitation", "AUTH_FLOW_INVALID", `UPDATE student_invitations SET superseded_at=${T}`],
  ["Invitation expiry equality", "AUTH_FLOW_INVALID", `UPDATE student_invitations SET created_at=${confirmAt - 259200},expires_at=${confirmAt}`],
  ["suspended matching contact", "AUTH_FLOW_INVALID", "UPDATE student_security_access SET access_state='suspended' WHERE student_id='s'"],
  ["deleted matching contact", "AUTH_FLOW_INVALID", "UPDATE students SET lifecycle='deleted',deleted_at=1 WHERE id='s'"],
  ["missing access for contact", "INTEGRITY_STATE_UNAVAILABLE", "DELETE FROM student_security_access WHERE student_id='s'"],
] as const)("refuses %s without changing any rows", async (branch, code, mutation) => {
  await proof("magic");
  if (branch.includes("contact")) await contact();
  await sql(mutation).run();
  const before = await readback();
  expect(await confirm()).toEqual({ status: "not-started", code });
  expect(await readback()).toEqual(before);
});

it("rejects an Open Registration proof without an Invitation after switching to Invitation Only", async () => {
  await registrationMode("open");
  await proof("magic", { address: "unregistered@example.org", invitation: false });
  await registrationMode("invitation_only");
  const before = await readback();
  expect(await confirm()).toEqual(invalid);
  expect(await readback()).toEqual(before);
});

it("does not fall back from a suspended stable binding even with another verified contact", async () => {
  await proof("google");
  await bind();
  await sql("INSERT INTO student_contacts VALUES ('other','Other',?,?,1)").bind(email, email).run();
  await sql("UPDATE student_security_access SET access_state='suspended' WHERE student_id='s'").run();
  const before = await readback();
  expect(await confirm()).toEqual(invalid);
  expect(await readback()).toEqual(before);
});

it("cannot switch to a reissued Invitation with the same invitation ID", async () => {
  await proof("google");
  await sql("UPDATE student_invitations SET superseded_at=?").bind(T).run();
  await sql("INSERT INTO student_invitations VALUES (?,'inv','student_invitation','invite@example.org',?,?,NULL,NULL)")
    .bind("f".repeat(64), T, T + 259200).run();
  const before = await readback();
  expect(await confirm()).toEqual(invalid);
  expect(await readback()).toEqual(before);
});

it("creates a new identity after the deleted Student's unique contact is released", async () => {
  await proof("magic");
  await contact();
  await sql("UPDATE students SET lifecycle='deleted',deleted_at=1 WHERE id='s'").run();
  expect(await confirm()).toEqual(invalid);
  await sql("DELETE FROM student_contacts WHERE student_id='s'").run();
  const before = await readback();
  expect((await confirm(fixed(confirmAt), { ...secondBrowser, preauthHash: browser.preauthHash })).status).toBe("committed");
  const after = await readback();
  expect(after.student_reservations).toEqual(before.student_reservations);
  expect(after.student_sessions.slice(0, -1)).toEqual(before.student_sessions);
  expect(after.student_sessions.at(-1)?.account_id).not.toBe("account");
  expect(after.student_contacts.at(-1)).toMatchObject({ email, name });
  expect(after.student_contacts.at(-1)?.student_id).not.toBe("s");
});

it.each([
  ["missing source", "INTEGRITY_STATE_UNAVAILABLE", "DELETE FROM student_google_flows WHERE consumed_at IS NOT NULL"],
  ["wrong source purpose", "INTEGRITY_STATE_UNAVAILABLE",
    "UPDATE student_registration_proofs SET source_purpose='student_magic_register',issuer=NULL,subject=NULL WHERE issuer IS NOT NULL"],
  ["wrong Browser", "INTEGRITY_STATE_UNAVAILABLE",
    `UPDATE student_google_flows SET preauth_hash='${"8".repeat(64)}' WHERE consumed_at IS NOT NULL`],
  ["wrong fixed proof expiry", "INTEGRITY_STATE_UNAVAILABLE", "UPDATE student_registration_proofs SET expires_at=expires_at+1 WHERE issuer IS NOT NULL"],
  ["wrong source Invitation", "INTEGRITY_STATE_UNAVAILABLE", "UPDATE student_google_flows SET invitation_hash=NULL WHERE consumed_at IS NOT NULL"],
  ["verifier retained", "INTEGRITY_STATE_UNAVAILABLE", "UPDATE student_google_flows SET code_verifier='retained' WHERE consumed_at IS NOT NULL"],
  ["superseded source", "AUTH_FLOW_INVALID", `UPDATE student_google_flows SET superseded_at=${T} WHERE consumed_at IS NOT NULL`],
] as const)("rejects Google proof with %s", async (_, code, mutation) => {
  await proof("google");
  await sql("INSERT INTO student_auth_preauth VALUES (?,?,?)").bind("8".repeat(64), T, T + 1800).run();
  await sql(mutation).run();
  const before = await readback();
  expect(await confirm()).toEqual({ status: "not-started", code });
  expect(await readback()).toEqual(before);
});

it("rejects Magic proof when its source email or normalization disagrees", async () => {
  const saved = await proof("magic");
  await sql("UPDATE student_magic_challenges SET email='changed@example.org',email_key='changed@example.org' WHERE token_hash=?")
    .bind(saved.source_flow_id).run();
  const before = await readback();
  expect(await confirm()).toEqual({ status: "not-started", code: "INTEGRITY_STATE_UNAVAILABLE" });
  expect(await readback()).toEqual(before);
});

it.each(["source", "Browser"] as const)("refuses expiry at the exact %s deadline", async deadline => {
  if (deadline === "Browser") await sql("UPDATE student_auth_preauth SET created_at=?,expires_at=? WHERE token_hash=?")
    .bind(T - 1790, T + 10, browser.preauthHash).run();
  await proof("magic");
  const before = await readback();
  expect(await confirm(fixed(T + (deadline === "Browser" ? 10 : 900)))).toEqual(invalid);
  expect(await readback()).toEqual(before);
});

type Fault = {
  failRead?: number;
  beforeBatch?: () => Promise<unknown>;
  changeTime?: (query: string, reads: number) => number;
  inject?: (primary: Primary, plan: Plan) => Plan;
  reply?: (results: Awaited<ReturnType<Primary["batch"]>>) => Awaited<ReturnType<Primary["batch"]>>;
  evidence?: boolean;
};
function instrument(fault: Fault) {
  let reads = 0;
  let batches = 0;
  const database: GoogleD1 = { withSession(constraint) {
    expect(constraint).toBe("first-primary");
    reads++;
    const primary = db.withSession(constraint);
    return {
      prepare(q) {
        if (reads === fault.failRead) throw new Error("Primary read unavailable");
        return primary.prepare(q.replaceAll(clock, String(fault.changeTime?.(q, reads) ?? confirmAt)));
      },
      async batch(plan) {
        batches++;
        await fault.beforeBatch?.();
        const before = await readback();
        let results;
        try { results = await primary.batch(fault.inject?.(primary, plan) ?? plan); }
        catch (error) {
          if (!fault.evidence) throw error;
          expect(String(error)).toMatch(/CHECK constraint failed/);
          expect(await readback()).toEqual(before);
          throw new ConfirmedRegistrationRollback();
        }
        return fault.reply?.(results) ?? results;
      },
    };
  } };
  return { database, counts: () => [reads, batches] };
}

it.each(["mode", "binding", "contact", "access", "proof replacement", "final expiry", "post-cleanup expiry", "final Invitation expiry"] as const)(
  "discards the plan after %s between candidate read and Commit", async change => {
    await proof("google");
    if (change === "access") await contact();
    if (change === "final Invitation expiry") await sql("UPDATE student_invitations SET created_at=?,expires_at=?")
      .bind(T + 10 - 259200, T + 10).run();
    let checkpoint: Awaited<ReturnType<typeof readback>> | undefined;
    const wrapper = instrument({
      evidence: true,
      async beforeBatch() {
        if (change === "mode") await registrationMode("open");
        if (change === "binding") await bind();
        if (change === "contact") await contact();
        if (change === "access") await sql("UPDATE student_security_access SET access_state='suspended' WHERE student_id='s'").run();
        if (change === "proof replacement") await proof("magic", { address: "replacement@example.org" });
        checkpoint = await readback();
      },
      changeTime(q, reads) {
        if (!["final expiry", "post-cleanup expiry", "final Invitation expiry"].includes(change)) return confirmAt;
        const finalGuard = q.includes("command_guards SET ok") && q.includes(clock);
        const atFinal = change === "post-cleanup expiry"
          ? finalGuard && q.includes("changes()=1 AND (SELECT json_array(created_at,expires_at)")
          : finalGuard && q.includes("allFlows");
        const late = change === "final Invitation expiry" ? T + 10 : T + 600;
        return reads > 1 || atFinal ? late : confirmAt;
      },
    });
    expect(await confirm(wrapper.database)).toEqual({ status: "rolled-back", code: "AUTH_FLOW_INVALID" });
    expect(wrapper.counts()).toEqual([2, 1]);
    expect(checkpoint).toBeDefined();
    expect(await readback()).toEqual(checkpoint);
  });

it.each([
  ["new", "mid rollback"], ["new", "end rollback"], ["new", "lost"], ["new", "native rejection"],
  ["link", "mid rollback"], ["link", "end rollback"], ["link", "lost"], ["link", "bad receipt"],
] as const)("keeps %s atomic on %s", async (branch, failure) => {
  const original = await proof("google");
  if (branch === "link") await contact();
  await sql("INSERT INTO student_invitations VALUES (?,'unrelated','student_invitation','other@example.org',?,?,NULL,NULL)")
    .bind("f".repeat(64), T, T + 259200).run();
  const before = await readback();
  const mid = failure === "mid rollback" || failure === "native rejection";
  const rolledBack = mid || failure === "end rollback";
  const wrapper = instrument({
    evidence: rolledBack && failure !== "native rejection",
    inject(primary, plan) {
      if (!rolledBack) return plan;
      const reject = primary.prepare("INSERT INTO student_registration_settings VALUES (2,'open')");
      // Both branches have already written by index 4 (Invitation or Google binding).
      return mid ? [...plan.slice(0, 4), reject, ...plan.slice(4)] : [...plan, reject];
    },
    reply(results) {
      if (failure === "lost") throw new Error("reply lost");
      if (failure === "bad receipt") return [...results.slice(0, -2), results.at(-1)!, results.at(-2)!];
      return results;
    },
  });
  const known = rolledBack && failure !== "native rejection";
  expect(await confirm(wrapper.database)).toEqual(known
    ? { status: "rolled-back", code: "INTEGRITY_STATE_UNAVAILABLE" } : unknown);
  expect(wrapper.counts()).toEqual([known ? 2 : 1, 1]);
  const after = await readback();
  if (rolledBack) {
    expect(after).toEqual(before);
    return;
  }

  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
  const creating = branch === "new";
  const studentId = after.students.find(r => !before.students.some(previous => previous.id === r.id))?.id;
  const accountId = creating
    ? after.student_accounts.find(r => !before.student_accounts.some(previous => previous.id === r.id))?.id
    : "account";
  if (creating) {
    expect(studentId).toEqual(expect.stringMatching(uuid));
    expect(accountId).toEqual(expect.stringMatching(uuid));
    expect(accountId).not.toBe(studentId);
  }
  const session = after.student_sessions.find(r => !before.student_sessions.some(previous => previous.id === r.id));
  const hash = session?.token_hash;
  expect(session?.id).toEqual(expect.stringMatching(uuid));
  expect(hash).toEqual(expect.stringMatching(/^[a-f0-9]{64}$/));
  expect(before.student_sessions.map(r => r.token_hash)).not.toContain(hash);
  expect(before.student_auth_preauth.map(r => r.token_hash)).not.toContain(hash);

  expect(after).toEqual({ ...before,
    ...(creating ? {
      students: [...before.students, { id: studentId, lifecycle: "active", deleted_at: null }],
      student_accounts: [...before.student_accounts, { id: accountId, student_id: studentId, role_scope: "student" }],
      student_security_access: [...before.student_security_access,
        { student_id: studentId, access_state: "active", updated_at: confirmAt }],
      student_contacts: [...before.student_contacts, { student_id: studentId, name, email, email_key: email, verified_at: confirmAt }],
    } : {}),
    bindings: [...before.bindings, { account_id: accountId, issuer, subject }],
    student_invitations: before.student_invitations.map(r =>
      creating && r.token_hash === original.invitation_hash ? { ...r, consumed_at: confirmAt } : r),
    student_registration_proofs: before.student_registration_proofs.filter(r => !belongs(r)),
    student_google_flows: before.student_google_flows.filter(r => !belongs(r)),
    student_auth_preauth: before.student_auth_preauth.filter(r => r.token_hash !== browser.preauthHash),
    student_sessions: [...before.student_sessions.map(r =>
      r.id === browser.oldSession.id && r.token_hash === browser.oldSession.tokenHash ? { ...r, revoked_at: confirmAt } : r),
      { id: session?.id, account_id: accountId, role_scope: "student", token_hash: hash,
        created_at: confirmAt, expires_at: confirmAt + 2592000, revoked_at: null }],
    command_guards: [],
  });
});

it.each([1, 2])("reports SERVICE_UNAVAILABLE if Primary read %i fails", async failRead => {
  await proof("magic");
  const before = await readback();
  const wrapper = instrument({
    failRead, evidence: true,
    inject: (primary, plan) => [...plan, primary.prepare("INSERT INTO student_registration_settings VALUES (2,'open')")],
  });
  expect(await confirm(wrapper.database)).toEqual({
    status: failRead === 1 ? "not-started" : "rolled-back", code: "SERVICE_UNAVAILABLE",
  });
  expect(wrapper.counts()).toEqual(failRead === 1 ? [1, 0] : [2, 1]);
  expect(await readback()).toEqual(before);
});

it.each(["same proof", "same identity", "same email", "same Invitation"] as const)(
  "commits one of two prepared candidates racing on %s", async conflict => {
    if (conflict !== "same Invitation") await registrationMode("open");
    const invitation = conflict === "same Invitation";
    await proof("google", { invitation });
    if (conflict !== "same proof") {
      await proof(conflict === "same identity" ? "google" : "magic", {
        context: secondBrowser, address: conflict === "same email" ? email : "different@gmail.com", invitation,
      });
    }
    const bothReady = Promise.withResolvers<void>();
    const firstDone = Promise.withResolvers<void>();
    let ready = 0;
    async function waitForBoth() {
      if (++ready === 2) bothReady.resolve();
      await bothReady.promise;
    }
    const first = instrument({ beforeBatch: waitForBoth });
    const second = instrument({ evidence: true, async beforeBatch() { await waitForBoth(); await firstDone.promise; } });
    const a = confirm(first.database).finally(() => firstDone.resolve());
    const b = confirm(second.database, conflict === "same proof" ? browser : secondBrowser);
    const [winner, loser] = await Promise.all([a, b]);
    expect(winner.status).toBe("committed");
    expect(loser).toEqual({ status: "rolled-back", code: "AUTH_FLOW_INVALID" });
    expect(first.counts()).toEqual([1, 1]);
    expect(second.counts()).toEqual([2, 1]);
    const after = await readback();
    expect(after.students).toHaveLength(3);
    expect(after.student_sessions).toHaveLength(4);
    expect(after.bindings).toHaveLength(1);
    expect(after.student_invitations[0].consumed_at).toBe(invitation ? confirmAt : null);
    expect(after.command_guards).toEqual([]);
    if (conflict !== "same proof")
      expect(after.student_registration_proofs.some(r => r.preauth_hash === secondBrowser.preauthHash)).toBe(true);
  });
