import { normalizeStudentEmail } from "../application/student-auth-primitives";
import type { StudentAuthLimits } from "../application/student-auth-rate";
import type { MagicCommand, MagicResult, StudentMagicStore } from "../application/student-magic-request";
import { prepareMagicDestination } from "./d1-student-auth-rate";

interface Result {
  success: boolean;
  error?: string;
  results: unknown[];
}
interface Statement {
  bind(...values: unknown[]): Statement;
  all(): Promise<Result>;
}
interface Primary {
  prepare(sql: string): Statement;
  batch(plan: Statement[]): Promise<Result[]>;
}
interface MagicD1 {
  withSession(constraint: "first-primary"): Primary;
}

// Only an independently certified rollback may enter the reclassification path.
export class ConfirmedMagicRollback extends Error {}

const unknown = { status: "unknown", code: "SERVICE_UNAVAILABLE" } as const;
const invalid = "AUTH_FLOW_INVALID";
const integrity = "INTEGRITY_STATE_UNAVAILABLE";
const now = "CAST(strftime('%s','now') AS INTEGER)";
const browser = (t: string) => `EXISTS (SELECT 1 FROM student_auth_preauth WHERE token_hash = ?
  AND expires_at = created_at + 1800 AND created_at <= ${t} AND ${t} < expires_at)`;
const invitation = (t: string) => `(SELECT token_hash FROM student_invitations WHERE token_hash = ?
  AND purpose = 'student_invitation' AND consumed_at IS NULL AND superseded_at IS NULL
  AND expires_at = created_at + 259200 AND created_at <= ${t} AND ${t} < expires_at)`;
const mode = "(SELECT mode FROM student_registration_settings WHERE id = 1)";

interface Candidate {
  active: number;
  student_id: string | null;
  email: string | null;
  mode: string | null;
  selected: string | null;
}

const validContact = `typeof(c.verified_at) = 'integer' AND a.id <> '' AND a.role_scope = 'student'
        AND sa.access_state IN ('active','suspended') AND
        ((s.lifecycle = 'active' AND s.deleted_at IS NULL) OR
         (s.lifecycle = 'deleted' AND typeof(s.deleted_at) = 'integer'))`;

// Plan the exact contact spelling (IDNA conversion lives in the Worker).
// No Account lookup during planning. Recheck the candidate after reservation.
async function inspect(session: Primary, c: MagicCommand, afterRollback = false) {
  const diagnostic = afterRollback ? `
    EXISTS (SELECT 1 FROM student_magic_challenges WHERE token_hash = ?) AS collision,
    EXISTS (SELECT 1 FROM student_accounts a
      JOIN students s ON s.id = a.student_id JOIN student_security_access sa ON sa.student_id = s.id
      WHERE a.student_id = c.student_id AND ${validContact}) AS linked,` : "";
  const result = await session.prepare(`SELECT ${diagnostic} ${browser(now)} AS active, student_id, email,
    CASE WHEN student_id IS NULL THEN ${mode} END AS mode, ${invitation(now)} AS selected
    FROM (SELECT 1) LEFT JOIN student_contacts c ON email_key = ?`)
    .bind(...(afterRollback ? [c.tokenHash] : []), c.preauthHash, c.invitationHash, c.emailKey).all();
  if (result.success !== true || result.error !== undefined || !Array.isArray(result.results) ||
      result.results.length !== 1) throw new Error();
  const row = result.results[0] as Candidate & { collision?: number; linked?: number };
  if (![0, 1].includes(row.active) || (row.selected !== null && row.selected !== c.invitationHash) ||
      (row.student_id !== null && typeof row.student_id !== "string") ||
      (row.email !== null && typeof row.email !== "string") ||
      (row.mode !== null && typeof row.mode !== "string")) throw new Error();
  return row;
}

function consistent(row: Candidate, key: string) {
  if (row.student_id === null) return row.email === null && ["open", "invitation_only"].includes(row.mode ?? "");
  return !!row.student_id && row.mode === null && !!row.email && row.email.trim() === row.email &&
    normalizeStudentEmail(row.email)?.emailKey === key;
}

async function classify(db: MagicD1, c: MagicCommand, before: Candidate) {
  const after = await inspect(db.withSession("first-primary"), c, true);
  const { collision, linked } = after;
  if ((collision !== 0 && collision !== 1) || (linked !== 0 && linked !== 1)) throw new Error();
  if (collision || !consistent(after, c.emailKey) || !!after.student_id !== !!linked) return integrity;
  if (!after.active || after.student_id !== before.student_id || after.email !== before.email ||
      after.mode !== before.mode || (before.selected && !after.selected)) return invalid;
  return integrity;
}

const pending = `email_key = ? AND purpose IN ('student_magic_login','student_magic_register')
  AND consumed_at IS NULL AND superseded_at IS NULL`;
// The partial UNIQUE index bounds the pending set to zero or one, even across purposes.
const retained = "json_array(token_hash,purpose,account_id,invitation_hash,created_at,expires_at)";
const old = `(SELECT ${retained} FROM student_magic_challenges WHERE ${pending})`;
const field = (name: string) => `json_extract(expected_read_set,'$.${name}')`;
const accepted = field("accepted");
const previous = field("old");
const selected = field("invitation");
const account = field("account");
const purpose = field("purpose");
const send = `${purpose} IS NOT NULL`;

async function prepare(session: Primary, c: MagicCommand, candidate: Candidate, limits?: StudentAuthLimits) {
  const rate = await prepareMagicDestination(session, c.email, limits);
  if (!rate) throw new Error();
  const guard = crypto.randomUUID();
  if (guard === rate.guardId) throw new Error();
  const sql = (query: string, ...args: unknown[]) => session.prepare(query).bind(...args);
  const check = (condition: string, ...args: unknown[]) => sql(
    `UPDATE command_guards SET ok = CASE WHEN ${condition} THEN 1 ELSE 0 END WHERE id = ?`, ...args, guard);
  const allowed = `EXISTS (SELECT 1 FROM (${rate.acceptedGuard}) r WHERE r.captured_at = g.captured_at)`;
  const address = candidate.email ?? c.email;
  const key = c.emailKey;
  // NULL state means broken references or a changed candidate, never a new registration.
  const state = `(SELECT json_object('account',a.id,'student',c.student_id,'verified',c.verified_at,
      'access',sa.access_state,'lifecycle',s.lifecycle,'deleted',s.deleted_at,
      'purpose',CASE WHEN c.student_id IS NULL THEN
        CASE WHEN ? = 'open' OR ${invitation("captured_at")} IS NOT NULL THEN 'student_magic_register' END
        WHEN s.lifecycle = 'active' AND sa.access_state = 'active' THEN 'student_magic_login' END,
      'invitation',${invitation("captured_at")},'accepted',1)
    FROM (SELECT 1) LEFT JOIN student_contacts c ON c.email_key = ?
    LEFT JOIN student_accounts a ON a.student_id = c.student_id
    LEFT JOIN students s ON s.id = c.student_id
    LEFT JOIN student_security_access sa ON sa.student_id = c.student_id
    WHERE c.student_id IS ? AND c.email IS ? AND CASE WHEN c.student_id IS NULL THEN ${mode} = ?
      ELSE ${validContact} END)`;
  const args = [candidate.mode, c.invitationHash, c.invitationHash, key, candidate.student_id, candidate.email, candidate.mode];
  const snapshot = `CASE WHEN ${allowed} THEN CASE WHEN ? THEN ${state} END ELSE '{"accepted":0}' END`;
  const params = [rate.guardId, Number(consistent(candidate, key)), ...args];
  const same = `json_remove(expected_read_set,'$.old') = ${snapshot}`;
  const replaced = `(${previous} IS NULL OR EXISTS (SELECT 1 FROM student_magic_challenges
    WHERE token_hash = json_extract(${previous},'$[0]') AND ${retained} = ${previous} AND email_key = ?
      AND consumed_at IS NULL AND superseded_at = captured_at))`;
  const saved = `EXISTS (SELECT 1 FROM student_magic_challenges WHERE token_hash = ? AND ${pending}
    AND purpose = ${purpose} AND account_id IS ${account} AND email = ? AND invitation_hash IS ${selected}
    AND created_at = captured_at AND expires_at = captured_at + 900 AND created_at <= ${now} AND ${now} < expires_at)`;
  const statements = [
    sql(`INSERT INTO command_guards(id,captured_at,expected_read_set,ok)
      SELECT ?,captured_at,'{}',CASE WHEN ${browser("captured_at")} THEN 1 ELSE 0 END
      FROM command_guards WHERE id = ?`, guard, c.preauthHash, rate.guardId),
    sql(`UPDATE command_guards AS g SET expected_read_set = coalesce(${snapshot},'{}') WHERE id = ?`, ...params, guard),
    sql(`UPDATE command_guards SET expected_read_set = json_set(expected_read_set,'$.old',
      CASE WHEN ${send} THEN ${old} END) WHERE id = ?`, key, guard),
    sql(`UPDATE command_guards AS g SET ok = CASE WHEN ${same} AND ${browser("captured_at")}
      AND (NOT (${send}) OR (${previous} IS ${old} AND NOT EXISTS
        (SELECT 1 FROM student_magic_challenges WHERE token_hash = ?))) THEN 1 ELSE 0 END WHERE id = ?`,
    ...params, c.preauthHash, key, c.tokenHash, guard),
    sql(`UPDATE student_magic_challenges SET superseded_at = (SELECT captured_at FROM command_guards WHERE id = ?)
      WHERE ${pending} AND token_hash = (SELECT json_extract(${previous},'$[0]') FROM command_guards AS g
        WHERE id = ? AND ${allowed} AND ${send})`, guard, key, guard, rate.guardId),
    check(`changes() = (${previous} IS NOT NULL) AND ${replaced}
      AND (NOT (${send}) OR ${old} IS NULL)`, key, key),
    sql(`INSERT INTO student_magic_challenges
      (token_hash,purpose,account_id,email,email_key,invitation_hash,created_at,expires_at)
      SELECT ?,${purpose},${account},?,?,${selected},captured_at,captured_at+900
      FROM command_guards AS g WHERE id = ? AND ${allowed} AND ${send}`,
    c.tokenHash, address, key, guard, rate.guardId),
    sql(`UPDATE command_guards AS g SET ok = CASE WHEN changes() = (${send}) AND ${same}
      AND ${browser(now)} AND ${replaced} AND (${selected} IS NULL OR ${selected} IS ${invitation(now)})
      AND (NOT (${send}) OR ${saved}) THEN 1 ELSE 0 END WHERE id = ?`,
    ...params, c.preauthHash, key, c.invitationHash, c.tokenHash, key, address, guard),
  ];
  const receipt = statements.length;
  statements.push(
    sql(`SELECT g.id,g.ok,g.captured_at,${accepted} AS accepted,${purpose} AS purpose,${account} AS account_id,
      ${selected} AS invitation_hash,m.token_hash,m.email,m.email_key,m.created_at,m.expires_at,
      m.purpose AS stored_purpose,m.account_id AS stored_account,m.invitation_hash AS stored_invitation
      FROM command_guards g LEFT JOIN student_magic_challenges m ON ${send} AND m.token_hash = ?
      WHERE g.id = ?`, c.tokenHash, guard),
    sql("DELETE FROM command_guards WHERE id = ?", guard),
  );
  const batch = rate.compose(statements[0], ...statements.slice(1));
  return { ...batch, guard, address, receipt: batch.consumerStart + receipt };
}

type Batch = Awaited<ReturnType<typeof prepare>>;

function confirm(batch: Batch, results: Result[], c: MagicCommand, candidate: Candidate): MagicResult {
  const rate = batch.outcome(results);
  const { receipt } = batch;
  if ((rate.status !== "committed" && rate.status !== "limited") ||
      !results.every((r, i) => r.results.length === Number(i === receipt || i === batch.rateReceipt))) return unknown;
  const event = results[batch.rateReceipt].results[0] as Record<string, unknown>;
  const row = results[receipt].results[0] as Record<string, unknown>;
  if (Object.keys(event).length !== 4 || Object.keys(row).length !== 15 || row.id !== batch.guard ||
      row.ok !== 1 || row.captured_at !== event.captured_at || row.accepted !== event.saved ||
      (row.invitation_hash !== null && row.invitation_hash !== c.invitationHash)) return unknown;
  if (row.purpose === null) {
    if (row.stored_purpose !== null || row.stored_account !== null || row.stored_invitation !== null ||
        row.token_hash !== null || row.email !== null || row.email_key !== null ||
        row.created_at !== null || row.expires_at !== null) return unknown;
    if (rate.status === "limited") {
      if (row.account_id !== null || row.invitation_hash !== null) return unknown;
    } else if (candidate.student_id === null
      ? candidate.mode !== "invitation_only" || row.invitation_hash !== null || row.account_id !== null
      : typeof row.account_id !== "string" || !row.account_id) return unknown;
    return { status: "suppressed" };
  }
  if (row.stored_purpose !== row.purpose || row.stored_account !== row.account_id ||
      row.stored_invitation !== row.invitation_hash || rate.status !== "committed" ||
      row.token_hash !== c.tokenHash || row.email !== batch.address ||
      row.email_key !== c.emailKey || row.created_at !== event.captured_at ||
      row.expires_at !== Number(event.captured_at) + 900) return unknown;
  if (candidate.student_id === null) {
    if (row.purpose !== "student_magic_register" || row.account_id !== null ||
        (candidate.mode !== "open" && !row.invitation_hash)) return unknown;
  } else if (row.purpose !== "student_magic_login" || typeof row.account_id !== "string" || !row.account_id) return unknown;
  return { status: "committed", tokenHash: c.tokenHash, email: batch.address };
}

export class D1StudentMagicStore implements StudentMagicStore {
  constructor(private readonly db: MagicD1, private readonly limits?: StudentAuthLimits) {}

  async execute(c: MagicCommand): Promise<MagicResult> {
    let session: Primary;
    let before: Candidate;
    let batch: Batch;
    try {
      if (normalizeStudentEmail(c.email)?.emailKey !== c.emailKey || c.email !== c.email.trim() ||
          ![c.tokenHash, c.preauthHash, ...(c.invitationHash === null ? [] : [c.invitationHash])]
            .every(value => typeof value === "string" && /^[a-f0-9]{64}$/.test(value))) throw new Error();
      session = this.db.withSession("first-primary");
      before = await inspect(session, c);
      if (!before.active) return { status: "not-started", code: invalid };
      batch = await prepare(session, c, before, this.limits);
    } catch {
      return { status: "not-started", code: "SERVICE_UNAVAILABLE" };
    }
    let results: Result[];
    try {
      results = await session.batch(batch.plan);
    } catch (error) {
      if (!(error instanceof ConfirmedMagicRollback)) return unknown;
      try {
        return { status: "rolled-back", code: await classify(this.db, c, before) };
      } catch {
        return { status: "rolled-back", code: "SERVICE_UNAVAILABLE" };
      }
    }
    try {
      return confirm(batch, results, c, before);
    } catch {
      return unknown;
    }
  }
}
