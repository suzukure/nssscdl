import { pending, oldFlows, proof, field, replaced } from "./d1-student-magic-browser";
import { normalizeStudentEmail } from "../application/student-auth-primitives";
import { isMagicLoginHash } from "../application/student-magic-login";
import type { MagicRegisterCommand, MagicRegisterFailure, StudentMagicRegisterStore } from "../application/student-magic-register";

interface Result { success: boolean; error?: string; results: unknown[] }
interface Statement { bind(...values: unknown[]): Statement; all(): Promise<Result> }
interface Primary { prepare(sql: string): Statement; batch(plan: Statement[]): Promise<Result[]> }
interface MagicRegisterD1 { withSession(constraint: "first-primary"): Primary }
// Independent evidence only. Native D1 rejection alone does not certify rollback.
export class ConfirmedMagicRegisterRollback extends Error {}
const now = "CAST(strftime('%s','now') AS INTEGER)";
const unknown = { status: "unknown", code: "SERVICE_UNAVAILABLE" } as const;
const purpose = "student_magic_register";
interface Candidate {
  evaluated_at: number; browser_created: number | null; browser_expires: number | null;
  token_hash: string | null; purpose: string; account_id: string | null;
  email: string; email_key: string; invitation_hash: string | null;
  created_at: number; expires_at: number; consumed_at: number | null; superseded_at: number | null;
}
const successful = (r: Result) => r?.success === true && r.error === undefined && Array.isArray(r.results);
async function inspect(session: Primary, c: MagicRegisterCommand): Promise<Candidate> {
  const result = await session.prepare(`SELECT ${now} AS evaluated_at,b.created_at AS browser_created,
    b.expires_at AS browser_expires,m.* FROM (SELECT 1)
    LEFT JOIN student_auth_preauth b ON b.token_hash=?
    LEFT JOIN student_magic_challenges m ON m.token_hash=?`).bind(c.preauthHash, c.challengeHash).all();
  if (!successful(result) || result.results.length !== 1) throw new Error();
  const r = result.results[0] as Candidate;
  if (Object.keys(r).length !== 13 || !Number.isSafeInteger(r.evaluated_at) ||
      (r.token_hash !== null && r.token_hash !== c.challengeHash)) throw new Error();
  return r;
}
function verdict(r: Candidate): MagicRegisterFailure["code"] | null {
  const t = r.evaluated_at;
  if (r.browser_created === null && r.browser_expires === null) return "AUTH_FLOW_INVALID";
  if (r.browser_created === null || r.browser_expires === null || !Number.isSafeInteger(r.browser_created) ||
      !Number.isSafeInteger(r.browser_expires) || r.browser_expires !== r.browser_created + 1800)
    return "INTEGRITY_STATE_UNAVAILABLE";
  if (t < r.browser_created || t >= r.browser_expires || r.token_hash === null || r.purpose !== purpose)
    return "AUTH_FLOW_INVALID";
  if (!Number.isSafeInteger(r.created_at) || !Number.isSafeInteger(r.expires_at) ||
      r.expires_at !== r.created_at + 900) return "INTEGRITY_STATE_UNAVAILABLE";
  if (r.consumed_at !== null || r.superseded_at !== null || t < r.created_at || t >= r.expires_at)
    return "AUTH_FLOW_INVALID";
  const address = typeof r.email === "string" && normalizeStudentEmail(r.email);
  if (r.account_id !== null || !address || address.email !== r.email || address.emailKey !== r.email_key ||
      (r.invitation_hash !== null && !isMagicLoginHash(r.invitation_hash))) return "INTEGRITY_STATE_UNAVAILABLE";
  return null;
}
function prepare(session: Primary, c: MagicRegisterCommand, r: Candidate, guard: string) {
  const sql = (q: string, ...args: unknown[]) => session.prepare(q).bind(...args);
  const check = (q: string, ...args: unknown[]) => sql(
    `UPDATE command_guards SET ok=CASE WHEN ${q} THEN 1 ELSE 0 END WHERE id=?`, ...args, guard);
  const b = c.preauthHash;
  const t = "(SELECT captured_at FROM command_guards WHERE id=?)";
  const live = (time: string, consumed: boolean) => `EXISTS (SELECT 1 FROM student_magic_challenges m
    JOIN student_auth_preauth b ON b.token_hash=? WHERE m.token_hash=? AND m.purpose='student_magic_register'
    AND m.account_id IS NULL AND m.email=? AND m.email_key=? AND m.invitation_hash IS ?
    AND m.created_at=? AND m.expires_at=m.created_at+900 AND m.created_at<=${time} AND ${time}<m.expires_at
    AND b.created_at=? AND b.expires_at=b.created_at+1800 AND b.created_at<=${time} AND ${time}<b.expires_at
    AND m.consumed_at ${consumed ? "=captured_at" : "IS NULL"} AND m.superseded_at IS NULL)`;
  const source = [b, c.challengeHash, r.email, r.email_key, r.invitation_hash, r.created_at, r.browser_created];
  const ended = `${replaced} AND NOT EXISTS (SELECT 1 FROM student_google_flows WHERE ${pending})
    AND (SELECT count(*) FROM student_google_flows WHERE preauth_hash=?)=${field("allFlows")}`;
  const saved = `EXISTS (SELECT 1 FROM student_registration_proofs p
    JOIN student_magic_challenges m ON m.token_hash=p.source_flow_id
    JOIN student_auth_preauth b ON b.token_hash=p.preauth_hash
    WHERE p.preauth_hash=? AND p.source_flow_id=? AND p.source_purpose=m.purpose
    AND p.issuer IS NULL AND p.subject IS NULL AND p.email=m.email AND p.email_key=m.email_key
    AND p.invitation_hash IS m.invitation_hash AND p.created_at=captured_at
    AND p.expires_at=min(m.expires_at,b.expires_at) AND p.created_at<=${now} AND ${now}<p.expires_at)`;
  return [
    sql(`INSERT INTO command_guards(id,captured_at,expected_read_set,ok) VALUES (?,${now},
      json_object('flows',json(${oldFlows}),'allFlows',(SELECT count(*) FROM student_google_flows WHERE preauth_hash=?),
      'proof',${proof}),1)`, guard, b, b, b),
    check(live("captured_at", false), ...source),
    sql(`UPDATE student_google_flows SET superseded_at=${t},code_verifier=NULL WHERE ${pending}`, guard, b),
    check(`changes()=json_array_length(expected_read_set,'$.flows') AND ${ended}
      AND ${proof} IS ${field("proof")}`, b, b, b, b),
    sql("DELETE FROM student_registration_proofs WHERE preauth_hash=?", b),
    check(`changes()=(${field("proof")} IS NOT NULL) AND ${proof} IS NULL`, b),
    sql(`UPDATE student_magic_challenges SET consumed_at=${t} WHERE token_hash=?
      AND purpose='student_magic_register' AND consumed_at IS NULL AND superseded_at IS NULL`, guard, c.challengeHash),
    check(`changes()=1 AND ${live("captured_at", true)}`, ...source),
    sql(`INSERT INTO student_registration_proofs
      (preauth_hash,source_flow_id,source_purpose,issuer,subject,email,email_key,invitation_hash,created_at,expires_at)
      SELECT b.token_hash,m.token_hash,m.purpose,NULL,NULL,m.email,m.email_key,m.invitation_hash,
        g.captured_at,min(m.expires_at,b.expires_at)
      FROM command_guards g JOIN student_magic_challenges m ON m.token_hash=?
      JOIN student_auth_preauth b ON b.token_hash=? WHERE g.id=?`, c.challengeHash, b, guard),
    check(`changes()=1 AND ${saved} AND ${live(now, true)} AND ${ended}`, b, c.challengeHash, ...source, b, b, b),
    sql(`SELECT g.id,g.ok,g.captured_at,m.consumed_at,p.* FROM command_guards g
      JOIN student_registration_proofs p ON p.preauth_hash=?
      JOIN student_magic_challenges m ON m.token_hash=p.source_flow_id WHERE g.id=?`, b, guard),
    sql("DELETE FROM command_guards WHERE id=? RETURNING id", guard),
  ];
}
export class D1StudentMagicRegisterStore implements StudentMagicRegisterStore {
  constructor(private readonly db: MagicRegisterD1) {}
  async execute(c: MagicRegisterCommand): ReturnType<StudentMagicRegisterStore["execute"]> {
    let session: Primary;
    let before: Candidate;
    let plan: Statement[];
    let guard: string;
    try {
      if (!isMagicLoginHash(c.preauthHash) || !isMagicLoginHash(c.challengeHash)) throw new Error();
      session = this.db.withSession("first-primary");
      before = await inspect(session, c);
      const code = verdict(before);
      if (code) return { status: "not-started", code };
      guard = crypto.randomUUID();
      plan = prepare(session, c, before, guard);
    } catch { return { status: "not-started", code: "SERVICE_UNAVAILABLE" }; }
    let results: Result[];
    try { results = await session.batch(plan); }
    catch (error) {
      if (!(error instanceof ConfirmedMagicRegisterRollback)) return unknown;
      try {
        const after = await inspect(this.db.withSession("first-primary"), c);
        const changed = before.browser_created !== after.browser_created || before.created_at !== after.created_at ||
          before.email !== after.email || before.invitation_hash !== after.invitation_hash;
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
      const t = row.captured_at;
      if (Object.keys(removed).length !== 1 || removed.id !== guard ||
          Object.keys(row).length !== 14 || row.id !== guard || row.ok !== 1 ||
          typeof t !== "number" || !Number.isSafeInteger(t) || row.created_at !== t || row.consumed_at !== t ||
          t < Math.max(before.created_at, Number(before.browser_created)) ||
          row.expires_at !== Math.min(before.expires_at, Number(before.browser_expires)) || t >= row.expires_at ||
          row.preauth_hash !== c.preauthHash || row.source_flow_id !== c.challengeHash || row.source_purpose !== purpose ||
          row.email !== before.email || row.email_key !== before.email_key || row.invitation_hash !== before.invitation_hash ||
          row.issuer !== null || row.subject !== null) return unknown;
      return { status: "committed", preauthHash: c.preauthHash, challengeHash: c.challengeHash };
    } catch { return unknown; }
  }
}
