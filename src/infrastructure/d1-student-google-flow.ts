import { isCanonicalToken } from "../application/student-auth-primitives";
import type { GoogleClaimTimes, GoogleCommand, GoogleCommit, GoogleFailure, StudentGoogleStore } from "../application/student-google-flow";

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
export interface GoogleD1 {
  withSession(constraint: "first-primary"): Primary;
}

// Requires independent evidence. Never derive this from a D1 error message.
export class ConfirmedGoogleRollback extends Error {}

const now = "CAST(strftime('%s','now') AS INTEGER)";
const purpose = "'student_google_login'";
const active = (t: string) => `created_at <= ${t} AND ${t} < expires_at`;
const browser = (t: string, exact = false) => `EXISTS (SELECT 1 FROM student_auth_preauth WHERE token_hash = ?
  AND expires_at = created_at + 1800 AND ${active(t)} ${exact ? "AND created_at = ? AND expires_at = ?" : ""})`;
const invitation = (t: string) => `(SELECT token_hash FROM student_invitations WHERE token_hash = ?
  AND purpose = 'student_invitation' AND consumed_at IS NULL AND superseded_at IS NULL
  AND expires_at = created_at + 259200 AND ${active(t)})`;
const pending = "preauth_hash = ? AND consumed_at IS NULL AND superseded_at IS NULL";
const claimable = (t: string) => `${pending} AND state_hash = ? AND purpose = ${purpose}
  AND claimed_at IS NULL AND ${active(t)}`;
const claimed = (t: string) => `${pending} AND state_hash = ? AND purpose = ${purpose}
  AND claimed_at BETWEEN created_at AND ${t} AND code_verifier IS NOT NULL AND ${active(t)}`;
const unknown = { status: "unknown", code: "SERVICE_UNAVAILABLE" } as const;
const invalid = "AUTH_FLOW_INVALID";
const integrity = "INTEGRITY_STATE_UNAVAILABLE";

interface Candidate {
  id: string;
  claimed_at: number | null;
  nonce_hash: string;
  code_verifier: string;
  redirect_uri: string;
  created_at: number;
  expires_at: number;
  invitation_hash: string | null;
  browser_created: number;
  browser_expires: number;
}

function hash(value: unknown) {
  return typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
}

function successful(r: Result) {
  return r?.success === true && r.error === undefined && Array.isArray(r.results);
}

const requiresClaimReceipt = (c: GoogleCommand) => c.kind === "code" || (c.kind === "terminate" && !!c.original);

// Read only for planning and for classification after a certified rollback.
export async function inspectGoogleFlow(session: Primary, c: GoogleCommand, afterRollback = false) {
  const start = c.kind === "start";
  const terminating = c.kind === "terminate";
  const query = start
    ? `SELECT ${browser(now)} AS active, ${invitation(now)} AS selected,
        EXISTS (SELECT 1 FROM student_google_flows WHERE id = ? OR state_hash = ?) AS collision`
    : `SELECT ${browser(now)} AS active, f.*, p.created_at AS browser_created, p.expires_at AS browser_expires
        FROM (SELECT 1) LEFT JOIN student_auth_preauth p ON p.token_hash = ? LEFT JOIN
        (SELECT id,claimed_at,nonce_hash,code_verifier,redirect_uri,created_at,expires_at,invitation_hash
         FROM student_google_flows WHERE ${terminating ? claimed(now) : claimable(now)}) f ON 1`;
  const args = start ? [c.preauthHash, c.invitationHash, c.id, c.stateHash] : [c.preauthHash, c.preauthHash, c.preauthHash, c.stateHash];
  const result = await session.prepare(query).bind(...args).all();
  if (!successful(result) || result.results.length !== 1) throw new Error();
  const row = result.results[0] as Candidate & { active: number; selected: string | null; collision: number };
  if (row.active !== 0 && row.active !== 1) throw new Error();
  if (start) {
    if ((row.selected !== null && row.selected !== c.invitationHash) ||
        (row.collision !== 0 && row.collision !== 1)) throw new Error();
    if (afterRollback && row.collision) return { code: integrity } as const;
    if (!row.active) return { code: invalid } as const;
    return { selected: row.selected } as const;
  }
  if (!row.active || row.id === null) return { code: invalid } as const;
  if (typeof row.id !== "string" || !row.id || !hash(row.nonce_hash) ||
      typeof row.code_verifier !== "string" || !isCanonicalToken(row.code_verifier) ||
      row.redirect_uri !== c.redirectUri || !Number.isSafeInteger(row.created_at) ||
      !Number.isSafeInteger(row.expires_at) || row.expires_at !== row.created_at + 600 ||
      !(row.invitation_hash === null || hash(row.invitation_hash))) return { code: integrity } as const;
  if (terminating && (row.id !== c.id || row.nonce_hash !== c.nonceHash ||
      row.code_verifier !== c.verifier || !Number.isSafeInteger(row.claimed_at))) return { code: integrity } as const;
  if (requiresClaimReceipt(c) &&
      (!Number.isSafeInteger(row.browser_created) || !Number.isSafeInteger(row.browser_expires))) {
    return { code: integrity } as const;
  }
  if (terminating && c.original && (row.claimed_at !== c.original.claimedAt ||
        row.created_at !== c.original.createdAt || row.expires_at !== c.original.expiresAt ||
        row.invitation_hash !== c.original.invitationHash || row.browser_created !== c.original.browserCreatedAt ||
        row.browser_expires !== c.original.browserExpiresAt)) return { code: integrity } as const;
  return { flow: row } as const;
}

// Capture the exact set in the batch, including expired and already claimed rows.
// Project only fields retained by supersede. The verifier never enters the Guard.
const retained = "json_array(id,purpose,state_hash,nonce_hash,redirect_uri,invitation_hash,created_at,expires_at,claimed_at)";
const oldSet = `(SELECT json_group_array(item) FROM
  (SELECT ${retained} AS item FROM student_google_flows WHERE ${pending} ORDER BY id))`;
const oldCount = "json_array_length(expected_read_set,'$.old')";
// Discarding an old proof never authorizes registration, even if it has expired.
const proof = `(SELECT json_array(source_flow_id,source_purpose,created_at,expires_at)
  FROM student_registration_proofs WHERE preauth_hash = ?)`;
const selected = "json_extract(expected_read_set,'$.invitation')";
const replaced = `NOT EXISTS (SELECT 1 FROM json_each(expected_read_set,'$.old') old
  WHERE NOT EXISTS (SELECT 1 FROM student_google_flows
    WHERE id = json_extract(old.value,'$[0]') AND preauth_hash = ? AND ${retained} = old.value
      AND consumed_at IS NULL AND superseded_at = captured_at AND code_verifier IS NULL))`;

function prepare(session: Primary, c: GoogleCommand, guard: string, flow?: Candidate) {
  const sql = (query: string, ...args: unknown[]) => session.prepare(query).bind(...args);
  const check = (condition: string, ...args: unknown[]) => sql(
    `UPDATE command_guards SET ok = CASE WHEN ${condition} THEN 1 ELSE 0 END WHERE id = ?`, ...args, guard);
  const t = "(SELECT captured_at FROM command_guards WHERE id = ?)";
  const b = c.preauthHash;
  const plan = [sql(`INSERT INTO command_guards(id,captured_at,expected_read_set,ok)
    VALUES (?,${now},'{}',1)`, guard)];
  if (c.kind === "start") {
    const capture = `json_object('old',json(${oldSet}),'proof',${proof},'invitation',${invitation("captured_at")})`;
    const targets = [b, b, c.invitationHash];
    const saved = `EXISTS (SELECT 1 FROM student_google_flows WHERE id = ? AND preauth_hash = ?
      AND purpose = ${purpose} AND state_hash = ? AND nonce_hash = ? AND code_verifier = ? AND redirect_uri = ?
      AND invitation_hash IS ${selected} AND created_at = captured_at AND expires_at = captured_at + 600
      AND claimed_at IS NULL AND consumed_at IS NULL AND superseded_at IS NULL AND ${active(now)})`;
    const values = [c.id, b, c.stateHash, c.nonceHash, c.verifier, c.redirectUri];
    plan.push(
      sql(`UPDATE command_guards SET expected_read_set = ${capture} WHERE id = ?`, ...targets, guard),
      check(`${browser("captured_at")} AND expected_read_set = ${capture}
        AND NOT EXISTS (SELECT 1 FROM student_google_flows WHERE id = ? OR state_hash = ?)`,
      b, ...targets, c.id, c.stateHash),
      sql(`UPDATE student_google_flows SET superseded_at = ${t}, code_verifier = NULL WHERE ${pending}`, guard, b),
      check(`changes() = ${oldCount} AND ${replaced}
        AND NOT EXISTS (SELECT 1 FROM student_google_flows WHERE ${pending})
        AND ${proof} IS json_extract(expected_read_set,'$.proof')`, b, b, b),
      sql("DELETE FROM student_registration_proofs WHERE preauth_hash = ?", b),
      check(`changes() = (json_extract(expected_read_set,'$.proof') IS NOT NULL) AND ${proof} IS NULL`, b),
      sql(`INSERT INTO student_google_flows
        (id,preauth_hash,purpose,state_hash,nonce_hash,code_verifier,redirect_uri,invitation_hash,created_at,expires_at)
        SELECT ?,?,${purpose},?,?,?,?,${selected},captured_at,captured_at+600 FROM command_guards WHERE id = ?`,
      ...values, guard),
      check(`changes() = 1 AND ${saved} AND ${browser(now)} AND ${replaced} AND ${proof} IS NULL
        AND NOT EXISTS (SELECT 1 FROM student_google_flows WHERE ${pending} AND id <> ?)
        AND ${selected} IS ${invitation("captured_at")}
        AND (${selected} IS NULL OR ${selected} IS ${invitation(now)})`,
      ...values, b, b, b, b, c.id, c.invitationHash, c.invitationHash),
    );
  } else {
    if (!flow) throw new Error();
    const exact = `id = ? AND nonce_hash = ? AND redirect_uri = ? AND created_at = ? AND expires_at = ?
      AND invitation_hash IS ?`;
    const values = [flow.id, flow.nonce_hash, c.redirectUri, flow.created_at, flow.expires_at, flow.invitation_hash];
    const exactBrowser = requiresClaimReceipt(c);
    const browserArgs = exactBrowser ? [b, flow.browser_created, flow.browser_expires] : [b];
    if (c.kind === "terminate") {
      const target = `${pending} AND state_hash = ? AND purpose = ${purpose} AND ${exact} AND claimed_at = ?`;
      const params = [b, c.stateHash, ...values, flow.claimed_at];
      plan.push(
        check(`${browser("captured_at", exactBrowser)} AND EXISTS (SELECT 1 FROM student_google_flows
          WHERE ${target} AND claimed_at BETWEEN created_at AND captured_at AND ${active("captured_at")}
          AND code_verifier = ?)`, ...browserArgs, ...params, c.verifier),
        sql(`UPDATE student_google_flows SET code_verifier = NULL WHERE ${target} AND code_verifier = ?`,
          ...params, c.verifier),
        check(`changes() = 1 AND ${browser(now, exactBrowser)} AND EXISTS (SELECT 1 FROM student_google_flows
          WHERE ${target} AND claimed_at <= ${now} AND ${active(now)} AND code_verifier IS NULL)`, ...browserArgs, ...params),
      );
    } else {
      const match = `${claimable("captured_at")} AND ${exact} AND code_verifier = ?`;
      const args = [b, c.stateHash, ...values, flow.code_verifier];
      plan.push(
        check(`${browser("captured_at", exactBrowser)} AND EXISTS (SELECT 1 FROM student_google_flows WHERE ${match})`, ...browserArgs, ...args),
        sql(`UPDATE student_google_flows SET claimed_at = ${t}${c.kind === "error" ? ", code_verifier = NULL" : ""}
          WHERE id = ? AND ${pending} AND state_hash = ? AND purpose = ${purpose} AND claimed_at IS NULL`,
        guard, flow.id, b, c.stateHash),
        check("changes() = 1"),
        check(`${browser(now, exactBrowser)} AND EXISTS (SELECT 1 FROM student_google_flows WHERE ${pending}
          AND state_hash = ? AND purpose = ${purpose} AND claimed_at = captured_at AND captured_at <= ${now} AND ${active(now)}
          AND ${exact} AND code_verifier IS ?)`, ...browserArgs, b, c.stateHash, ...values, c.kind === "error" ? null : flow.code_verifier),
      );
    }
  }
  if (requiresClaimReceipt(c)) {
    if (!flow) throw new Error();
    plan.push(sql(`SELECT g.id,g.ok,g.captured_at,f.claimed_at
      FROM command_guards g JOIN student_google_flows f ON f.id = ? WHERE g.id = ?`, flow.id, guard),
    sql("DELETE FROM command_guards WHERE id = ? RETURNING id", guard));
  } else {
    plan.push(sql("SELECT id,ok FROM command_guards WHERE id = ?", guard),
      sql("DELETE FROM command_guards WHERE id = ?", guard));
  }
  return plan;
}

export class D1StudentGoogleStore implements StudentGoogleStore {
  constructor(private readonly db: GoogleD1) {}

  async execute(c: GoogleCommand): Promise<GoogleCommit | GoogleFailure> {
    let session: Primary;
    let guard: string;
    let plan: Statement[];
    let before: Awaited<ReturnType<typeof inspectGoogleFlow>>;
    try {
      session = this.db.withSession("first-primary");
      before = await inspectGoogleFlow(session, c);
      if (before.code) return { status: "not-started", code: before.code };
      guard = crypto.randomUUID();
      plan = prepare(session, c, guard, before.flow);
    } catch {
      return { status: "not-started", code: "SERVICE_UNAVAILABLE" };
    }

    let results: Result[];
    try {
      results = await session.batch(plan);
    } catch (error) {
      if (!(error instanceof ConfirmedGoogleRollback)) return unknown;
      try {
        const after = await inspectGoogleFlow(this.db.withSession("first-primary"), c, true);
        return { status: "rolled-back", code: after.code ??
          (before.selected && !after.selected ? invalid : integrity) };
      } catch {
        return { status: "rolled-back", code: "SERVICE_UNAVAILABLE" };
      }
    }

    try {
      const confirmTimes = requiresClaimReceipt(c);
      const receiptIndex = plan.length - 2;
      if (!Array.isArray(results) || results.length !== plan.length ||
          !Array.from(results).every((r, i) => successful(r) &&
            r.results.length === Number(i === receiptIndex || (confirmTimes && i === receiptIndex + 1)))) {
        return unknown;
      }
      const receipt = results[receiptIndex].results[0] as { id: string; ok: number; captured_at: number; claimed_at: number };
      if (receipt.id !== guard || receipt.ok !== 1 || Object.keys(receipt).length !== (confirmTimes ? 4 : 2)) return unknown;
      if (confirmTimes) {
        const removed = results[receiptIndex + 1].results[0] as { id: string };
        const row = before.flow;
        if (removed.id !== guard || Object.keys(removed).length !== 1 || !row ||
            !Number.isSafeInteger(receipt.captured_at) ||
            receipt.claimed_at !== (c.kind === "code" ? receipt.captured_at : row.claimed_at) ||
            receipt.captured_at < Math.max(row.created_at, row.browser_created, row.claimed_at ?? 0) ||
            receipt.captured_at >= Math.min(row.expires_at, row.browser_expires)) return unknown;
      }
      if (c.kind !== "code") return { status: "committed", kind: c.kind };
      const row = before.flow;
      if (!row) return unknown;
      const original: GoogleClaimTimes = { claimedAt: receipt.captured_at, createdAt: row.created_at,
        expiresAt: row.expires_at, invitationHash: row.invitation_hash,
        browserCreatedAt: row.browser_created, browserExpiresAt: row.browser_expires };
      return { status: "committed", kind: "code", original, id: row.id, nonceHash: row.nonce_hash,
        verifier: row.code_verifier, redirectUri: c.redirectUri };
    } catch {
      return unknown;
    }
  }
}
