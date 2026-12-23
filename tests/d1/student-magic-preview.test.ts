import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { StudentMagicLogin } from "../../src/application/student-magic-login";
import { StudentMagicPreview } from "../../src/application/student-magic-preview";
import { StudentMagicRegister } from "../../src/application/student-magic-register";
import { D1StudentMagicLoginStore } from "../../src/infrastructure/d1-student-magic-login";
import { D1StudentMagicPreviewStore } from "../../src/infrastructure/d1-student-magic-preview";
import { D1StudentMagicRegisterStore } from "../../src/infrastructure/d1-student-magic-register";
import { hashToken, token as unknownToken } from "../integration/student-session-fixture";
import { browser, fixed, invalid, issue, migrate, seed, sender, snapshot, sql, T } from "./magic-consume-fixture";

const previewInvalid = { code: "AUTH_FLOW_INVALID" };
const integrity = { code: "INTEGRITY_STATE_UNAVAILABLE" };
const preview = (token: string, t = T, context = { preauthHash: browser.preauthHash }) =>
  new StudentMagicPreview(new D1StudentMagicPreviewStore(fixed(t))).preview(context, token);

beforeAll(migrate);
beforeEach(async () => {
  await seed();
  await sql("UPDATE student_registration_settings SET mode='open'").run();
});

describe.each([
  ["student_magic_login", "User+tag@example.org"],
  ["student_magic_register", "New+tag@Example.ORG"],
])("%s", (purpose, email) => {
  let bearer: string;
  beforeEach(async () => { bearer = await issue(email); });

  const consume = (t: number, context = browser) => {
    const store = fixed(t);
    return purpose === "student_magic_login"
      ? new StudentMagicLogin(new D1StudentMagicLoginStore(store)).consume(context, bearer)
      : new StudentMagicRegister(new D1StudentMagicRegisterStore(store)).consume(context, bearer);
  };

  it("returns only the saved Non-Gmail delivery address repeatedly on a different Browser", async () => {
    const hash = await hashToken(bearer);
    // Changes affecting authorization after issuance do not change the preview.
    await sql("UPDATE student_registration_settings SET mode='invitation_only'").run();
    await sql("UPDATE student_security_access SET access_state='suspended' WHERE student_id='s'").run();
    const before = await snapshot();
    expect(before.student_magic_challenges.find(row => row.token_hash === hash)).toMatchObject({
      purpose, email, created_at: T, expires_at: T + 900, consumed_at: null, superseded_at: null,
    });
    expect(browser.preauthHash).not.toBe(sender.preauthHash);
    expect(await preview(bearer)).toEqual({ email });
    expect(await preview(bearer, T + 899)).toEqual({ email });
    expect(await snapshot()).toEqual(before);
  });

  it.each([
    ["malformed", T], ["unknown", T], ["before creation", T - 1], ["at expiry", T + 900],
    ["past expiry", T + 901], ["missing pre-auth", T], ["future pre-auth", T], ["expired pre-auth", T],
    ["wrong purpose", T], ["corrupt expiry", T], ["corrupt pre-auth expiry", T], ["corrupt address", T],
  ])("rejects %s with no state change", async (kind, t) => {
    const hash = await hashToken(bearer);
    const preauthHash = kind === "missing pre-auth" ? "9".repeat(64) : browser.preauthHash;
    if (kind === "future pre-auth" || kind === "expired pre-auth") {
      const created = kind === "future pre-auth" ? T + 1 : T - 1800;
      await sql("UPDATE student_auth_preauth SET created_at=?,expires_at=? WHERE token_hash=?")
        .bind(created, created + 1800, preauthHash).run();
    }
    if (kind === "wrong purpose" || kind.startsWith("corrupt")) {
      const mutations: Record<string, string> = {
        "wrong purpose": "UPDATE student_magic_challenges SET purpose='student_invitation' WHERE token_hash=?",
        "corrupt expiry": "UPDATE student_magic_challenges SET expires_at=expires_at+1 WHERE token_hash=?",
        "corrupt pre-auth expiry": "UPDATE student_auth_preauth SET expires_at=expires_at+1 WHERE token_hash=?",
        "corrupt address": "UPDATE student_magic_challenges SET email_key='bad' WHERE token_hash=?",
      };
      await sql("PRAGMA ignore_check_constraints = ON").run();
      try { await sql(mutations[kind]).bind(kind === "corrupt pre-auth expiry" ? preauthHash : hash).run(); }
      finally { await sql("PRAGMA ignore_check_constraints = OFF").run(); }
    }
    const before = await snapshot();
    const token = kind === "unknown" ? unknownToken : kind === "malformed" ? bearer + "=" : bearer;
    expect(await preview(token, t, { preauthHash })).toEqual(kind.startsWith("corrupt") ? integrity : previewInvalid);
    expect(await snapshot()).toEqual(before);
  });

  it("classifies an unreadable Primary query without state changes", async () => {
    const before = await snapshot();
    const app = new StudentMagicPreview(new D1StudentMagicPreviewStore({
      withSession(constraint) {
        const primary = fixed().withSession(constraint);
        return { prepare: query => primary.prepare(query.replace("student_magic_challenges", "missing_table")) };
      },
    }));
    expect(await app.preview(browser, bearer)).toEqual({ code: "SERVICE_UNAVAILABLE" });
    expect(await snapshot()).toEqual(before);
  });

  it.each(["unchanged", "reissued", "consumed", "expired"])(
    "explicit consume after preview rechecks the latest state (%s)", async kind => {
      const before = await snapshot();
      expect(await preview(bearer)).toEqual({ email });
      expect(await snapshot()).toEqual(before);
      if (kind === "unchanged") {
        expect((await consume(T + 1)).status).toBe("committed");
        return;
      }
      if (kind === "reissued") {
        // Exactly one destination window after the first real request.
        const replacement = await issue(email, undefined, T + 60);
        expect(replacement).not.toBe(bearer);
        expect(await preview(replacement, T + 60)).toEqual({ email });
      }
      if (kind === "consumed") {
        expect((await consume(T + 1, { preauthHash: sender.preauthHash, oldSession: null })).status).toBe("committed");
      }
      const t = kind === "expired" ? T + 900 : T + 61;
      const latest = await snapshot();
      expect(await preview(bearer, t)).toEqual(previewInvalid);
      expect(await consume(t)).toEqual(invalid);
      expect(await snapshot()).toEqual(latest);
    });
});
