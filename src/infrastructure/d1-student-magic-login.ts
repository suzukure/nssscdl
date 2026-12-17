import { normalizeStudentEmail } from "../application/student-auth-primitives";
import { isMagicLoginHash, validMagicLoginContext, type MagicLoginCommand, type MagicLoginFailure,
  type MagicLoginCommit, type StudentMagicLoginStore } from "../application/student-magic-login";

interface Result { success: boolean; error?: string; results: unknown[] }
interface Statement { bind(...values: unknown[]): Statement; all(): Promise<Result> }
interface Primary { prepare(sql: string): Statement; batch(plan: Statement[]): Promise<Result[]> }
interface MagicLoginD1 { withSession(constraint: "first-primary"): Primary }
// Independent evidence only. Native D1 rejection alone does not certify rollback.
export class ConfirmedMagicLoginRollback extends Error {}
const now = "CAST(strftime('%s','now') AS INTEGER)";
const unknown = { status: "unknown", code: "SERVICE_UNAVAILABLE" } as const;
const browser = (t: string) => `EXISTS (SELECT 1 FROM student_auth_preauth WHERE token_hash=?
  AND expires_at=created_at+1800 AND created_at <= ${t} AND ${t} < expires_at)`;
const issuance = `EXISTS (SELECT 1 FROM student_accounts a JOIN students s ON s.id=a.student_id
  JOIN student_security_access sa ON sa.student_id=s.id JOIN student_contacts c ON c.student_id=s.id
  WHERE a.id=? AND a.student_id=? AND a.role_scope='student' AND s.lifecycle='active'
    AND s.deleted_at IS NULL AND sa.access_state='active' AND typeof(c.verified_at)='integer'
    AND c.email=? AND c.email_key=?)`;
const challengeValues = (alias = "") => "json_array(" +
  ["purpose", "account_id", "email", "email_key", "invitation_hash", "created_at", "expires_at"]
    .map(name => alias + name).join(",") + ")";
interface Candidate {
  active: number; evaluated_at: number; token_hash: string | null; purpose: string; account_id: string;
  email: string; email_key: string; created_at: number; expires_at: number;
  consumed_at: number | null; superseded_at: number | null; student_id: string; role_scope: string;
  lifecycle: string; deleted_at: number | null; access_state: string;
  contact_email: string; contact_key: string; verified_at: number; retained: string;
}
const successful = (r: Result) => r?.success === true && r.error === undefined && Array.isArray(r.results);
async function inspect(session: Primary, c: MagicLoginCommand): Promise<Candidate> {
  const r = await session.prepare(`SELECT ${browser(now)} AS active,${now} AS evaluated_at,m.*,
    ${challengeValues("m.")} AS retained,a.student_id,a.role_scope,s.lifecycle,s.deleted_at,sa.access_state,
    contact.email AS contact_email,contact.email_key AS contact_key,contact.verified_at
    FROM (SELECT 1) LEFT JOIN student_magic_challenges m ON m.token_hash=?
    LEFT JOIN student_accounts a ON a.id=m.account_id LEFT JOIN students s ON s.id=a.student_id
    LEFT JOIN student_security_access sa ON sa.student_id=s.id
    LEFT JOIN student_contacts contact ON contact.student_id=s.id`).bind(c.preauthHash, c.challengeHash).all();
  if (!successful(r) || r.results.length !== 1) throw new Error();
  const row = r.results[0] as Candidate;
  if (row.token_hash !== null && row.token_hash !== c.challengeHash) throw new Error();
  return row;
}
function verdict(r: Candidate): MagicLoginFailure["code"] | null {
  if (![0, 1].includes(r.active) || !Number.isSafeInteger(r.evaluated_at)) return "SERVICE_UNAVAILABLE";
  if (!r.active || r.token_hash === null || r.purpose !== "student_magic_login") return "AUTH_FLOW_INVALID";
  if (!Number.isSafeInteger(r.created_at) || !Number.isSafeInteger(r.expires_at) ||
      r.expires_at !== r.created_at + 900) return "INTEGRITY_STATE_UNAVAILABLE";
  if (r.consumed_at !== null || r.superseded_at !== null ||
      r.evaluated_at < r.created_at || r.evaluated_at >= r.expires_at) return "AUTH_FLOW_INVALID";
  if (typeof r.email_key !== "string" || typeof r.contact_key !== "string" ||
      typeof r.account_id !== "string" || !r.account_id || typeof r.student_id !== "string" || !r.student_id || r.role_scope !== "student" ||
      !["active", "deleted"].includes(r.lifecycle) || !["active", "suspended"].includes(r.access_state) ||
      (r.lifecycle === "active" ? r.deleted_at !== null : !Number.isSafeInteger(r.deleted_at)) ||
      !Number.isSafeInteger(r.verified_at) || typeof r.contact_email !== "string" ||
      normalizeStudentEmail(r.contact_email)?.emailKey !== r.contact_key ||
      r.contact_email.trim() !== r.contact_email || typeof r.email !== "string" ||
      normalizeStudentEmail(r.email)?.emailKey !== r.email_key || r.email.trim() !== r.email ||
      typeof r.retained !== "string") return "INTEGRITY_STATE_UNAVAILABLE";
  return r.contact_key !== r.email_key || r.lifecycle !== "active" || r.access_state !== "active"
    ? "AUTH_FLOW_INVALID" : null;
}
// Match Google start: capture even claimed flows, without copying their verifier.
const pending = "preauth_hash=? AND consumed_at IS NULL AND superseded_at IS NULL";
const retained = "json_array(id,purpose,state_hash,nonce_hash,redirect_uri,invitation_hash,created_at,expires_at,claimed_at)";
const oldFlows = `(SELECT json_group_array(item) FROM
  (SELECT ${retained} AS item FROM student_google_flows WHERE ${pending} ORDER BY id))`;
const proof = `(SELECT json_array(source_flow_id,source_purpose,created_at,expires_at)
  FROM student_registration_proofs WHERE preauth_hash=?)`;
const field = (key: string) => `json_extract(expected_read_set,'$.${key}')`;

function prepare(session: Primary, c: MagicLoginCommand, r: Candidate, guard: string) {
  const sql = (q: string, ...args: unknown[]) => session.prepare(q).bind(...args);
  const check = (q: string, ...args: unknown[]) => sql(
    `UPDATE command_guards SET ok=CASE WHEN ${q} THEN 1 ELSE 0 END WHERE id=?`, ...args, guard);
  const b = c.preauthHash;
  const t = "(SELECT captured_at FROM command_guards WHERE id=?)";
  const identity = [r.account_id, r.student_id, r.contact_email, r.email_key];
  const live = (time: string, consumed: boolean) => `EXISTS (SELECT 1 FROM student_magic_challenges
    WHERE token_hash=? AND account_id=? AND email_key=? AND ${challengeValues()}=? AND purpose='student_magic_login'
      AND expires_at=created_at+900 AND created_at <= ${time} AND ${time} < expires_at
      AND consumed_at ${consumed ? "= captured_at" : "IS NULL"} AND superseded_at IS NULL)`;
  const source = [c.challengeHash, r.account_id, r.email_key, r.retained];
  const old = c.oldSession;
  const oldArgs = [old?.id ?? null, old?.tokenHash ?? null];
  const oldRow = `(SELECT json_array(id,token_hash,account_id,created_at,expires_at,revoked_at)
    FROM student_sessions WHERE id=? AND token_hash=? AND role_scope='student')`;
  const replaced = `NOT EXISTS (SELECT 1 FROM json_each(expected_read_set,'$.flows') f WHERE NOT EXISTS
    (SELECT 1 FROM student_google_flows WHERE id=json_extract(f.value,'$[0]') AND preauth_hash=?
      AND ${retained}=f.value AND consumed_at IS NULL AND superseded_at=captured_at AND code_verifier IS NULL))`;
  const oldFinal = old ? `EXISTS (SELECT 1 FROM student_sessions WHERE id=? AND token_hash=? AND role_scope='student'
    AND json_array(id,token_hash,account_id,created_at,expires_at)=json_remove(${field("session")},'$[5]')
    AND revoked_at=coalesce(json_extract(${field("session")},'$[5]'),captured_at))` : "1";
  const saved = `EXISTS (SELECT 1 FROM student_sessions WHERE id=? AND token_hash=? AND account_id=? AND role_scope='student'
    AND created_at=captured_at AND expires_at=captured_at+2592000 AND revoked_at IS NULL
    AND created_at <= ${now} AND ${now} < expires_at)`;
  const savedArgs = [c.sessionId, c.sessionHash, r.account_id];
  // Recheck after FK cleanup using the original browser lifetime captured before deletion.
  const final = `${issuance} AND ${live(now, true)} AND ${saved} AND ${oldFinal} AND ${proof} IS NULL
    AND captured_at <= ${now} AND ${field("browserCreated")} <= ${now} AND ${now} < ${field("browserExpires")}`;
  const finalArgs = [...identity, ...source, ...savedArgs, ...(old ? oldArgs : []), b];
  const plan = [
    sql(`INSERT INTO command_guards(id,captured_at,expected_read_set,ok) VALUES (?,${now},'{}',1)`, guard),
    sql(`UPDATE command_guards SET expected_read_set=json_object('flows',json(${oldFlows}),
      'allFlows',(SELECT count(*) FROM student_google_flows WHERE preauth_hash=?),'proof',${proof},
      'session',${oldRow},'browserCreated',(SELECT created_at FROM student_auth_preauth WHERE token_hash=?),
      'browserExpires',(SELECT expires_at FROM student_auth_preauth WHERE token_hash=?)) WHERE id=?`,
    b, b, b, ...oldArgs, b, b, guard),
    check(`${browser("captured_at")} AND ${issuance} AND ${live("captured_at", false)}
      AND (?=0 OR ${field("session")} IS NOT NULL)
      AND NOT EXISTS (SELECT 1 FROM student_sessions WHERE id=? OR token_hash=?)`,
    b, ...identity, ...source, Number(old !== null), c.sessionId, c.sessionHash),
    sql(`UPDATE student_google_flows SET superseded_at=${t},code_verifier=NULL WHERE ${pending}`, guard, b),
    check(`changes()=json_array_length(expected_read_set,'$.flows') AND ${replaced}
      AND NOT EXISTS (SELECT 1 FROM student_google_flows WHERE ${pending})
      AND ${proof} IS ${field("proof")}`, b, b, b),
    sql("DELETE FROM student_registration_proofs WHERE preauth_hash=?", b),
    check(`changes()=(${field("proof")} IS NOT NULL) AND ${proof} IS NULL`, b),
    sql(`UPDATE student_magic_challenges SET consumed_at=${t} WHERE token_hash=?
      AND purpose='student_magic_login' AND consumed_at IS NULL AND superseded_at IS NULL`, guard, c.challengeHash),
    check("changes()=1"),
    sql(`INSERT INTO student_sessions(id,token_hash,account_id,role_scope,created_at,expires_at,revoked_at)
      SELECT ?,?,?,'student',captured_at,captured_at+2592000,NULL FROM command_guards WHERE id=?`, ...savedArgs, guard),
    check(`changes()=1 AND ${saved}`, ...savedArgs),
  ];
  if (old) plan.push(
    sql(`UPDATE student_sessions SET revoked_at=${t} WHERE id=? AND token_hash=? AND revoked_at IS NULL`, guard, ...oldArgs),
    check(`changes()=(json_extract(${field("session")},'$[5]') IS NULL) AND ${oldFinal}`, ...oldArgs),
  );
  plan.push(
    check(`${final} AND ${browser(now)} AND ${replaced}
      AND (SELECT count(*) FROM student_google_flows WHERE preauth_hash=?)=${field("allFlows")}`, ...finalArgs, b, b, b),
    sql("DELETE FROM student_google_flows WHERE preauth_hash=?", b),
    check(`changes()=${field("allFlows")} AND NOT EXISTS (SELECT 1 FROM student_google_flows WHERE preauth_hash=?)`, b),
    sql("DELETE FROM student_auth_preauth WHERE token_hash=?", b),
    check(`changes()=1 AND NOT EXISTS (SELECT 1 FROM student_auth_preauth WHERE token_hash=?)
      AND NOT EXISTS (SELECT 1 FROM student_google_flows WHERE preauth_hash=?) AND ${final}`, b, b, ...finalArgs),
    sql(`SELECT g.id,g.ok,g.captured_at,s.id AS session_id,s.token_hash,s.account_id,s.role_scope,s.created_at,s.expires_at,s.revoked_at
      FROM command_guards g JOIN student_sessions s ON s.id=? WHERE g.id=?`, c.sessionId, guard),
    sql("DELETE FROM command_guards WHERE id=? RETURNING id", guard),
  );
  return plan;
}
export class D1StudentMagicLoginStore implements StudentMagicLoginStore {
  constructor(private readonly db: MagicLoginD1) {}
  async execute(c: MagicLoginCommand): Promise<MagicLoginFailure | MagicLoginCommit> {
    let session: Primary;
    let before: Candidate;
    let plan: Statement[];
    let guard: string;
    try {
      if (!validMagicLoginContext(c) || !isMagicLoginHash(c.challengeHash) || !isMagicLoginHash(c.sessionHash) ||
          typeof c.sessionId !== "string" || !c.sessionId || c.sessionId === c.oldSession?.id ||
          [c.challengeHash, c.preauthHash, c.oldSession?.tokenHash].includes(c.sessionHash)) throw new Error();
      session = this.db.withSession("first-primary");
      before = await inspect(session, c);
      const code = verdict(before);
      if (code) return { status: "not-started", code };
      guard = crypto.randomUUID();
      if (guard === c.sessionId || guard === c.oldSession?.id) throw new Error();
      plan = prepare(session, c, before, guard);
    } catch { return { status: "not-started", code: "SERVICE_UNAVAILABLE" }; }
    let results: Result[];
    try { results = await session.batch(plan); }
    catch (error) {
      if (!(error instanceof ConfirmedMagicLoginRollback)) return unknown;
      try {
        const after = await inspect(this.db.withSession("first-primary"), c);
        const changed = before.account_id !== after.account_id || before.student_id !== after.student_id ||
          before.contact_email !== after.contact_email || before.email_key !== after.email_key;
        return { status: "rolled-back", code: verdict(after) ??
          (changed ? "AUTH_FLOW_INVALID" : "INTEGRITY_STATE_UNAVAILABLE") };
      } catch { return { status: "rolled-back", code: "SERVICE_UNAVAILABLE" }; }
    }
    try {
      const receipt = plan.length - 2;
      if (!Array.isArray(results) || results.length !== plan.length ||
          !Array.from(results).every((r, i) => successful(r) && r.results.length === Number(i >= receipt))) return unknown;
      const row = results[receipt].results[0] as Record<string, unknown>;
      const removed = results[receipt + 1].results[0] as Record<string, unknown>;
      if (Object.keys(removed).length !== 1 || removed.id !== guard ||
          Object.keys(row).length !== 10 || row.role_scope !== "student" || row.id !== guard || row.ok !== 1 ||
          row.session_id !== c.sessionId || row.token_hash !== c.sessionHash || row.account_id !== before.account_id ||
          !Number.isSafeInteger(row.captured_at) || row.created_at !== row.captured_at ||
          !Number.isSafeInteger(row.expires_at) || row.expires_at !== Number(row.captured_at) + 2592000 || row.revoked_at !== null) return unknown;
      return { status: "committed", sessionId: c.sessionId, sessionHash: c.sessionHash,
        createdAt: Number(row.created_at), expiresAt: Number(row.expires_at) };
    } catch { return unknown; }
  }
}
