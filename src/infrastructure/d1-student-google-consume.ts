import type { GoogleConsumeCommand, GoogleConsumeCommit, StudentGoogleConsumeStore } from "../application/student-google-provider";
import type { GoogleFailure } from "../application/student-google-flow";
import { normalizeStudentEmail } from "../application/student-auth-primitives";
import { field, oldFlows, pending, proof, replaced } from "./d1-student-magic-browser";
import { ConfirmedGoogleRollback, inspectGoogleFlow, type GoogleD1 } from "./d1-student-google-flow";

type Primary = ReturnType<GoogleD1["withSession"]>;
const now = "CAST(strftime('%s','now') AS INTEGER)";
const purpose = "'student_google_login'";
const unknown = { status: "unknown", code: "SERVICE_UNAVAILABLE" } as const;
const binding = "(SELECT account_id FROM student_google_bindings WHERE issuer=? AND subject=?)";
const access = `a.role_scope,s.id,s.lifecycle,s.deleted_at,sa.access_state`;
const accessJoins = `LEFT JOIN students s ON s.id=a.student_id LEFT JOIN student_security_access sa ON sa.student_id=s.id`;
const boundAccount = (id: string) => `(SELECT json_array(a.id,${access})
  FROM student_accounts a ${accessJoins} WHERE a.id=${id})`;
const contact = `(SELECT json_array(a.id,${access},c.student_id,c.email,c.email_key,c.verified_at)
  FROM student_contacts c LEFT JOIN student_accounts a ON a.student_id=c.student_id ${accessJoins} WHERE c.email_key=?)`;
const oldRow = `(SELECT json_array(id,token_hash,account_id,created_at,expires_at,revoked_at)
  FROM student_sessions WHERE id=? AND token_hash=? AND role_scope='student')`;

type Candidate = { binding: string | null; account: string | null; contact: string | null };
type Decision = { kind: "bound" | "link"; accountId: string } | { kind: "proof" };
const successful = (r: { success: boolean; error?: string; results: unknown[] }) =>
  r?.success === true && r.error === undefined && Array.isArray(r.results);

function decide(row: Candidate, emailKey: string): Decision | GoogleFailure["code"] {
  if (row.binding === null && row.contact === null) return { kind: "proof" };
  const value = row.binding === null ? row.contact : row.account;
  if (value === null) return "INTEGRITY_STATE_UNAVAILABLE";
  const [id, role, student, lifecycle, deleted, accessState, owner, email, key, verified] = JSON.parse(value);
  if (typeof id !== "string" || !id || typeof student !== "string" || !student || role !== "student" ||
      !["active", "deleted"].includes(lifecycle) || !["active", "suspended"].includes(accessState) ||
      (lifecycle === "active" ? deleted !== null : !Number.isSafeInteger(deleted)) ||
      (row.binding === null && (owner !== student || typeof email !== "string" || email.trim() !== email ||
        key !== emailKey || normalizeStudentEmail(email)?.emailKey !== key || !Number.isSafeInteger(verified))) ||
      (row.binding !== null && row.binding !== id)) return "INTEGRITY_STATE_UNAVAILABLE";
  if (lifecycle !== "active" || accessState !== "active") return "AUTH_FLOW_INVALID";
  return { kind: row.binding === null ? "link" : "bound", accountId: id };
}

async function inspect(session: Primary, c: GoogleConsumeCommand) {
  const source = await inspectGoogleFlow(session, c.claim);
  if (source.code) return { code: source.code } as const;
  const { issuer, subject, verifiedEmail } = c.identity;
  const result = await session.prepare(`SELECT b.account_id AS binding,
    ${boundAccount("b.account_id")} AS account,
    CASE WHEN b.account_id IS NULL THEN ${contact} END AS contact
    FROM (SELECT ${binding} AS account_id) b`).bind(verifiedEmail.emailKey, issuer, subject).all();
  if (!successful(result) || result.results.length !== 1) throw new Error();
  const row = result.results[0] as Candidate;
  if (![row.binding, row.account, row.contact].every(v => v === null || typeof v === "string")) throw new Error();
  const decision = decide(row, verifiedEmail.emailKey);
  return typeof decision === "string" ? { code: decision } as const : { decision, row } as const;
}

function planConsume(session: Primary, c: GoogleConsumeCommand, d: Decision, row: Candidate, guard: string) {
  const sql = (query: string, ...args: unknown[]) => session.prepare(query).bind(...args);
  const check = (condition: string, ...args: unknown[]) => sql(
    `UPDATE command_guards SET ok=CASE WHEN ${condition} THEN 1 ELSE 0 END WHERE id=?`, ...args, guard);
  const t = "(SELECT captured_at FROM command_guards WHERE id=?)";
  const b = c.preauthHash;
  const { claim, identity: { issuer, subject, verifiedEmail } } = c;
  const original = claim.original;
  const pref = [b, original.browserCreatedAt, original.browserExpiresAt];
  const browser = (time: string) => `EXISTS (SELECT 1 FROM student_auth_preauth WHERE token_hash=?
    AND created_at=? AND expires_at=? AND created_at <= ${time} AND ${time} < expires_at)`;
  const source = `preauth_hash=? AND id=? AND purpose=${purpose} AND state_hash=? AND nonce_hash=?
    AND redirect_uri=? AND invitation_hash IS ? AND created_at=? AND expires_at=? AND claimed_at=?
    AND superseded_at IS NULL`;
  const sourceArgs = [b, claim.id, claim.stateHash, claim.nonceHash, claim.redirectUri,
    original.invitationHash, original.createdAt, original.expiresAt, original.claimedAt];
  const consumed = `EXISTS (SELECT 1 FROM student_google_flows WHERE ${source}
    AND consumed_at=captured_at AND code_verifier IS NULL)`;
  const contactGuard = d.kind === "bound" ? "1" : `${contact} IS ?`;
  const contactArgs = d.kind === "bound" ? [] : [verifiedEmail.emailKey, row.contact];
  const accountGuard = d.kind === "bound" ? `${boundAccount("?")} IS ?` : "1";
  const accountArgs = d.kind === "bound" ? [d.accountId, row.account] : [];
  const candidate = `${binding} IS ? AND ${contactGuard} AND ${accountGuard}`;
  const candidates = (after: boolean) => [issuer, subject,
    after && d.kind === "link" ? d.accountId : row.binding, ...contactArgs, ...accountArgs];

  const old = d.kind === "proof" ? null : c.oldSession;
  const oldArgs = [old?.id ?? null, old?.tokenHash ?? null];
  const capture = `json_object('flows',json(${oldFlows}),
    'allFlows',(SELECT count(*) FROM student_google_flows WHERE preauth_hash=?),
    'proof',${proof},'session',${oldRow})`;
  const plan = [
    sql(`INSERT INTO command_guards(id,captured_at,expected_read_set,ok) VALUES (?,${now},'{}',1)`, guard),
    check(`${browser("captured_at")} AND ${candidate} AND EXISTS (SELECT 1 FROM student_google_flows WHERE ${source}
      AND consumed_at IS NULL AND code_verifier=? AND claimed_at BETWEEN created_at AND captured_at
      AND captured_at < expires_at)`, ...pref, ...candidates(false), ...sourceArgs, claim.verifier),
    sql(`UPDATE student_google_flows SET consumed_at=${t},code_verifier=NULL WHERE ${source}
      AND consumed_at IS NULL AND code_verifier=?`, guard, ...sourceArgs, claim.verifier),
    check(`changes()=1 AND ${consumed}`, ...sourceArgs),
    // Capture other unfinished flows after consuming the source so supersede cannot touch it.
    sql(`UPDATE command_guards SET expected_read_set=${capture} WHERE id=?`, b, b, b, ...oldArgs, guard),
    sql(`UPDATE student_google_flows SET superseded_at=${t},code_verifier=NULL WHERE ${pending}`, guard, b),
    check(`changes()=json_array_length(expected_read_set,'$.flows') AND ${replaced}
      AND NOT EXISTS (SELECT 1 FROM student_google_flows WHERE ${pending})`, b, b),
    sql("DELETE FROM student_registration_proofs WHERE preauth_hash=?", b),
    check(`changes()=(${field("proof")} IS NOT NULL) AND ${proof} IS NULL`, b),
  ];
  const deadline = `captured_at <= ${now} AND ${now} < min(?,?)`;
  const deadlines = [original.expiresAt, original.browserExpiresAt];
  const final = `${candidate} AND ${deadline}`;
  const finalArgs = [...candidates(true), ...deadlines];

  if (d.kind === "proof") {
    const values = [b, claim.id, issuer, subject, verifiedEmail.email, verifiedEmail.emailKey, original.invitationHash];
    const saved = `preauth_hash=? AND source_flow_id=? AND source_purpose=${purpose} AND issuer=? AND subject=?
      AND email=? AND email_key=? AND invitation_hash IS ? AND created_at=captured_at AND expires_at=min(?,?)`;
    plan.push(
      sql(`INSERT INTO student_registration_proofs(preauth_hash,source_flow_id,source_purpose,issuer,subject,
        email,email_key,invitation_hash,created_at,expires_at)
        SELECT ?,?,${purpose},?,?,?,?,?,captured_at,min(?,?) FROM command_guards WHERE id=?`, ...values, ...deadlines, guard),
      check(`changes()=1 AND EXISTS (SELECT 1 FROM student_registration_proofs WHERE ${saved})`,
        ...values, ...deadlines),
      check(`${final} AND ${browser(now)} AND ${consumed} AND ${replaced}
        AND NOT EXISTS (SELECT 1 FROM student_google_flows WHERE ${pending})
        AND EXISTS (SELECT 1 FROM student_registration_proofs WHERE ${saved})`,
        ...finalArgs, ...pref, ...sourceArgs, b, b, ...values, ...deadlines),
      sql(`SELECT g.id,g.ok,g.captured_at,p.source_flow_id,p.source_purpose,p.preauth_hash,p.issuer,p.subject,
        p.email,p.email_key,p.invitation_hash,p.created_at,p.expires_at
        FROM command_guards g JOIN student_registration_proofs p ON p.preauth_hash=? WHERE g.id=?`, b, guard),
    );
  } else {
    if (d.kind === "link") plan.push(
      sql("INSERT INTO student_google_bindings(account_id,issuer,subject) VALUES (?,?,?)", d.accountId, issuer, subject),
      check(`changes()=1 AND ${binding}=?`, issuer, subject, d.accountId),
    );
    const issuance = `EXISTS (SELECT 1 FROM student_accounts a ${accessJoins} WHERE a.id=? AND a.role_scope='student'
      AND s.lifecycle='active' AND s.deleted_at IS NULL AND sa.access_state='active')`;
    const values = [c.sessionId, c.sessionHash, d.accountId];
    const saved = `EXISTS (SELECT 1 FROM student_sessions WHERE id=? AND token_hash=? AND account_id=? AND role_scope='student'
      AND created_at=captured_at AND expires_at=captured_at+2592000 AND revoked_at IS NULL
      AND created_at <= ${now} AND ${now} < expires_at)`;
    const oldFinal = old ? `EXISTS (SELECT 1 FROM student_sessions WHERE id=? AND token_hash=? AND role_scope='student'
      AND json_array(id,token_hash,account_id,created_at,expires_at)=json_remove(${field("session")},'$[5]')
      AND revoked_at=coalesce(json_extract(${field("session")},'$[5]'),captured_at))` : "1";
    const login = `${final} AND ${issuance} AND ${saved} AND ${oldFinal} AND ${proof} IS NULL`;
    const loginArgs = [...finalArgs, d.accountId, ...values, ...(old ? oldArgs : []), b];
    plan.push(
      check(`${issuance} AND (?=0 OR ${field("session")} IS NOT NULL)
        AND NOT EXISTS (SELECT 1 FROM student_sessions WHERE id=? OR token_hash=?)`,
        d.accountId, Number(!!old), c.sessionId, c.sessionHash),
      sql(`INSERT INTO student_sessions(id,token_hash,account_id,role_scope,created_at,expires_at,revoked_at)
        SELECT ?,?,?,'student',captured_at,captured_at+2592000,NULL FROM command_guards WHERE id=?`, ...values, guard),
      check(`changes()=1 AND ${saved}`, ...values),
    );
    if (old) plan.push(
      sql(`UPDATE student_sessions SET revoked_at=${t} WHERE id=? AND token_hash=? AND revoked_at IS NULL`, guard, ...oldArgs),
      check(`changes()=(json_extract(${field("session")},'$[5]') IS NULL) AND ${oldFinal}`, ...oldArgs),
    );
    plan.push(
      check(`${login} AND ${browser(now)} AND ${consumed} AND ${replaced}
        AND (SELECT count(*) FROM student_google_flows WHERE preauth_hash=?)=${field("allFlows")}`,
        ...loginArgs, ...pref, ...sourceArgs, b, b),
      sql("DELETE FROM student_google_flows WHERE preauth_hash=?", b),
      check(`changes()=${field("allFlows")} AND NOT EXISTS (SELECT 1 FROM student_google_flows WHERE preauth_hash=?)`, b),
      sql("DELETE FROM student_auth_preauth WHERE token_hash=?", b),
      check(`changes()=1 AND NOT EXISTS (SELECT 1 FROM student_auth_preauth WHERE token_hash=?)
        AND NOT EXISTS (SELECT 1 FROM student_google_flows WHERE preauth_hash=?) AND ${login}`, b, b, ...loginArgs),
      sql(`SELECT g.id,g.ok,g.captured_at,s.id AS session_id,s.token_hash,s.account_id,s.role_scope,s.created_at,s.expires_at,s.revoked_at
        FROM command_guards g JOIN student_sessions s ON s.id=? WHERE g.id=?`, c.sessionId, guard),
    );
  }
  plan.push(sql("DELETE FROM command_guards WHERE id=? RETURNING id", guard));
  return plan;
}

export class D1StudentGoogleConsumeStore implements StudentGoogleConsumeStore {
  constructor(private readonly db: GoogleD1) {}

  async execute(c: GoogleConsumeCommand): Promise<GoogleFailure | GoogleConsumeCommit> {
    let session: Primary;
    let before: Awaited<ReturnType<typeof inspect>>;
    let plan: ReturnType<typeof planConsume>;
    let guard: string;
    try {
      if (c.preauthHash !== c.claim.preauthHash) throw new Error();
      session = this.db.withSession("first-primary");
      before = await inspect(session, c);
      if (before.code) return { status: "not-started", code: before.code };
      guard = crypto.randomUUID();
      if (guard === c.sessionId || guard === c.oldSession?.id) throw new Error();
      plan = planConsume(session, c, before.decision, before.row, guard);
    } catch { return { status: "not-started", code: "SERVICE_UNAVAILABLE" }; }

    let results: Awaited<ReturnType<Primary["batch"]>>;
    try { results = await session.batch(plan); }
    catch (error) {
      if (!(error instanceof ConfirmedGoogleRollback)) return unknown;
      try {
        const after = await inspect(this.db.withSession("first-primary"), c);
        return { status: "rolled-back", code: after.code ??
          (JSON.stringify(after.row) === JSON.stringify(before.row) ? "INTEGRITY_STATE_UNAVAILABLE" : "AUTH_FLOW_INVALID") };
      } catch { return { status: "rolled-back", code: "SERVICE_UNAVAILABLE" }; }
    }

    try {
      const receipt = plan.length - 2;
      if (!Array.isArray(results) || results.length !== plan.length ||
          !Array.from(results).every((r, i) => successful(r) && r.results.length === Number(i >= receipt))) return unknown;
      const row = results[receipt].results[0] as Record<string, unknown>;
      const removed = results[receipt + 1].results[0] as Record<string, unknown>;
      const createdAt = Number(row.captured_at);
      const original = c.claim.original;
      const deadline = Math.min(original.expiresAt, original.browserExpiresAt);
      if (removed.id !== guard || Object.keys(removed).length !== 1 || row.id !== guard || row.ok !== 1 ||
          !Number.isSafeInteger(row.captured_at) || row.created_at !== createdAt ||
          createdAt < original.claimedAt || createdAt >= deadline) return unknown;
      if (before.decision.kind === "proof") {
        if (Object.keys(row).length !== 13 || row.source_flow_id !== c.claim.id ||
            row.source_purpose !== "student_google_login" || row.preauth_hash !== c.preauthHash ||
            row.issuer !== c.identity.issuer || row.subject !== c.identity.subject ||
            row.email !== c.identity.verifiedEmail.email || row.email_key !== c.identity.verifiedEmail.emailKey ||
            row.invitation_hash !== original.invitationHash || row.expires_at !== deadline) return unknown;
        return { status: "committed", kind: "proof", sourceId: c.claim.id, createdAt, expiresAt: deadline };
      }
      if (Object.keys(row).length !== 10 || row.session_id !== c.sessionId || row.token_hash !== c.sessionHash ||
          row.account_id !== before.decision.accountId || row.role_scope !== "student" || row.revoked_at !== null ||
          row.expires_at !== createdAt + 2592000) return unknown;
      return { status: "committed", kind: "login", sessionId: c.sessionId, sessionHash: c.sessionHash,
        createdAt, expiresAt: createdAt + 2592000 };
    } catch { return unknown; }
  }
}
