import { normalizeStudentEmail } from "../application/student-auth-primitives";
import { isMagicLoginHash, validMagicLoginContext, type MagicLoginFailure } from "../application/student-magic-login";
import { registrationName, type RegistrationCommand, type StudentRegistrationStore } from "../application/student-registration-confirm";
import { binding, boundAccount, contact, decide, issuance, type Candidate } from "./d1-student-account-binding";
import type { GoogleD1 } from "./d1-student-google-flow";
import { field } from "./d1-student-magic-browser";

type Primary = ReturnType<GoogleD1["withSession"]>;
type Code = MagicLoginFailure["code"];
type Purpose = "student_google_login" | "student_magic_register";
type Proof = [string, Purpose, string | null, string | null, string, string, string | null, number, number];
type Lifetime = [number, number];
type Source = [string, string | null, string | null, string | null, string | null, string | null,
  number, number, number, number | null, number | null, number];
type Invitation = [string, string, number, number, number | null, number | null];

const now = "CAST(strftime('%s','now') AS INTEGER)";
const invalid = "AUTH_FLOW_INVALID";
const integrity = "INTEGRITY_STATE_UNAVAILABLE";
const unknown = { status: "unknown", code: "SERVICE_UNAVAILABLE" } as const;

// Only independent evidence can establish rollback. D1 errors alone are inconclusive.
export class ConfirmedRegistrationRollback extends Error {}

const browserRow = `(SELECT json_array(created_at,expires_at)
  FROM student_auth_preauth WHERE token_hash=?)`;
const proofValues = `json_array(source_flow_id,source_purpose,issuer,subject,email,email_key,
  invitation_hash,created_at,expires_at)`;
const proofRow = `(SELECT ${proofValues} FROM student_registration_proofs WHERE preauth_hash=?)`;
const googleSource = (id: string) => `(SELECT json_array(purpose,preauth_hash,state_hash,nonce_hash,redirect_uri,invitation_hash,
  created_at,expires_at,consumed_at,superseded_at,claimed_at,code_verifier IS NULL)
  FROM student_google_flows WHERE id=${id})`;
const magicSource = (id: string) => `(SELECT json_array(purpose,account_id,email,email_key,NULL,invitation_hash,
  created_at,expires_at,consumed_at,superseded_at,NULL,1)
  FROM student_magic_challenges WHERE token_hash=${id})`;
const invitationValues = (consumed: string) => `json_array(invitation_id,purpose,created_at,expires_at,${consumed},superseded_at)`;
const invitationRow = (hash: string, afterConsume = false) => `(SELECT ${invitationValues(afterConsume ? "NULL" : "consumed_at")}
  FROM student_invitations WHERE token_hash=${hash} ${afterConsume ? "AND consumed_at=captured_at" : ""})`;
const mode = "(SELECT mode FROM student_registration_settings WHERE id=1)";
const flows = "(SELECT count(*) FROM student_google_flows WHERE preauth_hash=?)";
const foreignProof = `EXISTS (SELECT 1 FROM student_google_flows g JOIN student_registration_proofs p
  ON p.source_flow_id=g.id AND p.source_purpose='student_google_login'
  WHERE g.preauth_hash=? AND p.preauth_hash<>g.preauth_hash)`;
const oldRow = `(SELECT json_array(id,token_hash,account_id,created_at,expires_at,revoked_at)
  FROM student_sessions WHERE id=? AND token_hash=? AND role_scope='student')`;

interface ReadSet extends Candidate {
  browser: string | null;
  proof: string | null;
  source: string | null;
  old_session: string | null;
  mode: string | null;
  invitation: string | null;
  foreign_proof: number;
}
type IssuanceContext = {
  accountId: string; roleScope: "student"; sourceFlowId: string; sourcePurpose: Purpose;
};
type PlanDecision =
  | { kind: "new"; invitationHash: string | null }
  | { kind: "bound" | "link"; accountId: string };

const successful = (r: { success: boolean; error?: string; results: unknown[] }) =>
  r?.success === true && r.error === undefined && Array.isArray(r.results);
const nonempty = (value: unknown): value is string => typeof value === "string" && value.trim().length > 0;
const lifetime = ([created, expires]: Lifetime, duration: number) =>
  Number.isSafeInteger(created) && Number.isSafeInteger(expires) && expires === created + duration;

function validateSource(p: Proof, b: Lifetime, s: Source, hash: string, t: number): Code | null {
  const [id, purpose, issuer, subject, email, key, invitation, created, expiry] = p;
  const [sourcePurpose, owner, stateOrEmail, nonceOrKey, redirect, sourceInvitation,
    sourceCreated, sourceExpiry, consumed, superseded, claimed, verifierCleared] = s;
  const google = purpose === "student_google_login";
  const address = typeof email === "string" && normalizeStudentEmail(email);
  if ((!google && purpose !== "student_magic_register") || purpose !== sourcePurpose ||
      !address || address.email !== email || address.emailKey !== key ||
      (invitation !== null && !isMagicLoginHash(invitation)) || invitation !== sourceInvitation ||
      !lifetime([sourceCreated, sourceExpiry], google ? 600 : 900) || !Number.isSafeInteger(created) ||
      created !== consumed || created < Math.max(b[0], sourceCreated) || created >= expiry ||
      expiry !== Math.min(b[1], sourceExpiry)) return integrity;
  if (google) {
    if (!nonempty(id) || !nonempty(issuer) || !nonempty(subject) || owner !== hash ||
        !isMagicLoginHash(stateOrEmail) || !isMagicLoginHash(nonceOrKey) || !nonempty(redirect) ||
        !URL.canParse(redirect) || new URL(redirect).protocol !== "https:" ||
        redirect !== new URL(redirect).origin + "/api/auth/student/google/callback" ||
        sourceCreated < b[0] || claimed === null || !Number.isSafeInteger(claimed) ||
        claimed < sourceCreated || claimed > created || verifierCleared !== 1) return integrity;
  } else if (!isMagicLoginHash(id) || issuer !== null || subject !== null ||
      owner !== null || stateOrEmail !== email || nonceOrKey !== key) return integrity;
  return superseded !== null || t < created || t >= expiry ? invalid : null;
}

function registrationDecision(row: ReadSet, p: Proof, t: number): PlanDecision | Code {
  const account = decide(row, p[5]);
  if (typeof account === "string") return account;
  if (account.kind !== "proof") return account;
  if (row.mode === "open") return { kind: "new", invitationHash: null };
  if (row.mode !== "invitation_only") return integrity;
  if (p[6] === null) return invalid;
  if (row.invitation === null) return integrity;
  const [id, purpose, created, expires, consumed, superseded]: Invitation = JSON.parse(row.invitation);
  if (!nonempty(id) || purpose !== "student_invitation" || !lifetime([created, expires], 259200)) return integrity;
  if (consumed !== null || superseded !== null || t < created || t >= expires) return invalid;
  return { kind: "new", invitationHash: p[6] };
}

async function inspect(session: Primary, c: RegistrationCommand) {
  const result = await session.prepare(`WITH candidate AS (
      SELECT p.*, ${proofValues} AS proof,
        (SELECT account_id FROM student_google_bindings WHERE issuer=p.issuer AND subject=p.subject) AS binding
      FROM student_registration_proofs p WHERE preauth_hash=?
    ), identity AS (
      SELECT p.*, ${boundAccount("p.binding", true)} AS account,
        CASE WHEN p.binding IS NULL THEN ${contact("p.email_key", true)} END AS contact
      FROM (SELECT 1) LEFT JOIN candidate p ON 1
    )
    SELECT ${now} AS evaluated_at, ${browserRow} AS browser, proof, binding, account, contact,
      CASE source_purpose WHEN 'student_google_login' THEN ${googleSource("source_flow_id")}
        WHEN 'student_magic_register' THEN ${magicSource("source_flow_id")} END AS source,
      CASE WHEN binding IS NULL AND contact IS NULL AND proof IS NOT NULL THEN ${mode} END AS mode,
      CASE WHEN binding IS NULL AND contact IS NULL AND proof IS NOT NULL AND ${mode}='invitation_only'
        THEN ${invitationRow("identity.invitation_hash")} END AS invitation,
      ${oldRow} AS old_session, ${foreignProof} AS foreign_proof
    FROM identity`).bind(c.preauthHash, c.preauthHash, c.oldSession?.id ?? null,
    c.oldSession?.tokenHash ?? null, c.preauthHash).all();
  if (!successful(result) || result.results.length !== 1) throw new Error();
  const { evaluated_at: t, ...row } = result.results[0] as ReadSet & { evaluated_at: number };
  if (!Number.isSafeInteger(t) || ![0, 1].includes(row.foreign_proof) ||
      ![row.browser, row.proof, row.source, row.binding, row.account, row.contact,
        row.mode, row.invitation, row.old_session].every(v => v === null || typeof v === "string")) throw new Error();
  if (row.proof === null) return { code: invalid } as const;
  if (row.browser === null) return { code: integrity } as const;
  const b: Lifetime = JSON.parse(row.browser);
  if (!lifetime(b, 1800) || row.source === null || row.foreign_proof ||
      (c.oldSession && row.old_session === null)) return { code: integrity } as const;
  if (t < b[0] || t >= b[1]) return { code: invalid } as const;
  const p: Proof = JSON.parse(row.proof);
  const source: Source = JSON.parse(row.source);
  const code = validateSource(p, b, source, c.preauthHash, t);
  if (code) return { code } as const;
  const sourceHashes = p[1] === "student_google_login" ? [source[2], source[3]] : [p[0]];
  if ([...sourceHashes, p[6]].includes(c.sessionHash)) return { code: "SERVICE_UNAVAILABLE" } as const;
  const decision = registrationDecision(row, p, t);
  return typeof decision === "string" ? { code: decision } as const : { row, p, decision } as const;
}

type RegistrationCandidate = { row: ReadSet; p: Proof; decision: PlanDecision };

function prepare(session: Primary, c: RegistrationCommand, before: RegistrationCandidate, guard: string) {
  const { row, p, decision } = before;
  const [sourceId, purpose, issuer, subject, email, key] = p;
  const b = c.preauthHash;
  const google = purpose === "student_google_login";
  const create = decision.kind === "new";
  const link = google && (decision.kind === "link" || create);
  const issuanceContext: IssuanceContext = {
    accountId: create ? crypto.randomUUID() : decision.accountId,
    roleScope: "student", sourceFlowId: sourceId, sourcePurpose: purpose,
  };
  const { accountId, roleScope } = issuanceContext;
  const studentId = create ? crypto.randomUUID() : null;
  const invitation = create ? decision.invitationHash : null;
  const sql = (q: string, ...args: unknown[]) => session.prepare(q).bind(...args);
  const check = (q: string, ...args: unknown[]) => sql(
    `UPDATE command_guards SET ok=CASE WHEN ${q} THEN 1 ELSE 0 END WHERE id=?`, ...args, guard);
  const t = "(SELECT captured_at FROM command_guards WHERE id=?)";
  const source = google ? googleSource("?") : magicSource("?");
  const oldArgs = [c.oldSession?.id ?? null, c.oldSession?.tokenHash ?? null];
  // Freeze the proof/source/deadlines before deleting the proof. Initial CHECK compares
  // these in-batch values with the validated Primary candidate.
  const validTime = (time: string) => `captured_at <= ${time}
    AND json_extract(${field("proof")},'$[7]') <= captured_at
    AND ${time} < json_extract(${field("proof")},'$[8]')
    ${invitation === null ? "" : `AND json_extract(${field("invitation")},'$[2]') <= captured_at
      AND ${time} < json_extract(${field("invitation")},'$[3]')`}`;
  const initialAccount = decision.kind === "bound" ? `${boundAccount("?", true)} IS ?` : `${contact("?", true)} IS ?`;
  const initialAccountArgs = decision.kind === "bound" ? [accountId, row.account] : [key, row.contact];
  const plan = [
    sql(`INSERT INTO command_guards(id,captured_at,expected_read_set,ok) VALUES (?,${now},
      json_object('browser',${browserRow},'proof',${proofRow},'source',${source},'allFlows',${flows},
        'session',${oldRow},'invitation',${invitationRow("?")}),1)`,
    guard, b, b, sourceId, b, ...oldArgs, invitation),
    check(`${field("browser")} IS ? AND ${field("proof")} IS ? AND ${field("source")} IS ?
      AND (?=0 OR ${field("session")} IS NOT NULL) AND ${field("invitation")} IS ?
      AND ${validTime("captured_at")} AND NOT ${foreignProof}
      AND ${binding} IS ? AND ${initialAccount}
      ${create ? `AND ${mode} IS ?` : ""}
      AND NOT EXISTS (SELECT 1 FROM student_sessions WHERE id=? OR token_hash=?)`,
    row.browser, row.proof, row.source, Number(c.oldSession !== null), row.invitation, b, issuer, subject, row.binding,
    ...initialAccountArgs, ...(create ? [row.mode] : []), c.sessionId, c.sessionHash),
  ];
  if (invitation !== null) plan.push(
    sql(`UPDATE student_invitations SET consumed_at=${t} WHERE token_hash=? AND purpose='student_invitation'
      AND consumed_at IS NULL AND superseded_at IS NULL AND expires_at=created_at+259200
      AND created_at <= ${t} AND ${t} < expires_at`, guard, invitation, guard, guard),
    check(`changes()=1 AND ${invitationRow("?", true)} IS ${field("invitation")}`, invitation),
  );
  if (create) plan.push(
    sql("INSERT INTO students(id,lifecycle,deleted_at) VALUES (?,'active',NULL)", studentId),
    check("changes()=1"),
    sql(`INSERT INTO student_security_access(student_id,access_state,updated_at) VALUES (?,'active',${t})`, studentId, guard),
    check("changes()=1"),
    sql("INSERT INTO student_accounts(id,student_id,role_scope) VALUES (?,?,'student')", accountId, studentId),
    check("changes()=1"),
    sql(`INSERT INTO student_contacts(student_id,name,email,email_key,verified_at) VALUES (?,?,?,?,${t})`,
      studentId, c.name, email, key, guard),
    check("changes()=1"),
  );
  if (link) plan.push(
    sql("INSERT INTO student_google_bindings(account_id,issuer,subject) VALUES (?,?,?)", accountId, issuer, subject),
    check(`changes()=1 AND ${binding}=?`, issuer, subject, accountId),
  );
  const finalAccount = create ? `${contact("?", true)} IS json_array(?,'student',?,'active',NULL,'active',?,?,?,captured_at,captured_at)
    AND EXISTS (SELECT 1 FROM student_contacts WHERE student_id=? AND name=?)` : initialAccount;
  const finalAccountArgs = create ? [key, accountId, studentId, studentId, email, key, studentId, c.name] : initialAccountArgs;
  const identity = `${binding} IS ? AND ${finalAccount} AND ${issuance}`;
  const identityArgs = [issuer, subject, link ? accountId : row.binding, ...finalAccountArgs, accountId];
  const values = [c.sessionId, c.sessionHash, accountId];
  const saved = `EXISTS (SELECT 1 FROM student_sessions WHERE id=? AND token_hash=? AND account_id=? AND role_scope='student'
    AND created_at=captured_at AND expires_at=captured_at+2592000 AND revoked_at IS NULL
    AND created_at <= ${now} AND ${now} < expires_at)`;
  const oldFinal = c.oldSession ? `EXISTS (SELECT 1 FROM student_sessions WHERE id=? AND token_hash=? AND role_scope='student'
    AND json_array(id,token_hash,account_id,created_at,expires_at)=json_remove(${field("session")},'$[5]')
    AND revoked_at=coalesce(json_extract(${field("session")},'$[5]'),captured_at))` : "1";
  plan.push(
    check(identity, ...identityArgs),
    sql(`DELETE FROM student_registration_proofs WHERE preauth_hash=? AND ${proofValues}=
      (SELECT ${field("proof")} FROM command_guards WHERE id=?)`, b, guard),
    check(`changes()=1 AND ${proofRow} IS NULL`, b),
    sql(`INSERT INTO student_sessions(id,token_hash,account_id,role_scope,created_at,expires_at,revoked_at)
      SELECT ?,?,a.id,?,g.captured_at,g.captured_at+2592000,NULL
      FROM command_guards g JOIN student_accounts a ON a.id=?
      WHERE g.id=? AND json_extract(${field("proof")},'$[0]')=? AND json_extract(${field("proof")},'$[1]')=?`,
      c.sessionId, c.sessionHash, roleScope, accountId, guard, issuanceContext.sourceFlowId, issuanceContext.sourcePurpose),
    check(`changes()=1 AND ${saved}`, ...values),
  );
  if (c.oldSession) plan.push(
    sql(`UPDATE student_sessions SET revoked_at=${t} WHERE id=? AND token_hash=? AND role_scope='student' AND revoked_at IS NULL`,
      guard, ...oldArgs),
    check(`changes()=(json_extract(${field("session")},'$[5]') IS NULL) AND ${oldFinal}`, ...oldArgs),
  );

  const final = `${validTime(now)} AND ${identity} AND ${saved} AND ${oldFinal} AND ${proofRow} IS NULL
    ${create ? `AND ${mode} IS ?` : ""}
    ${invitation === null ? "" : `AND ${invitationRow("?", true)} IS ${field("invitation")}`}`;
  const finalArgs = [...identityArgs, ...values, ...(c.oldSession ? oldArgs : []), b,
    ...(create ? [row.mode] : []), ...(invitation === null ? [] : [invitation])];
  plan.push(
    check(`${final} AND ${browserRow} IS ${field("browser")} AND ${source} IS ${field("source")}
      AND NOT ${foreignProof} AND ${flows}=${field("allFlows")}`, ...finalArgs, b, sourceId, b, b),
    sql("DELETE FROM student_google_flows WHERE preauth_hash=?", b),
    check(`changes()=${field("allFlows")} AND ${flows}=0`, b),
    sql("DELETE FROM student_auth_preauth WHERE token_hash=?", b),
    check(`changes()=1 AND ${browserRow} IS NULL AND ${flows}=0 AND ${final}
      AND ${source} IS ${google ? "NULL" : field("source")}`, b, b, ...finalArgs, sourceId),
    sql(`SELECT g.id,g.ok,g.captured_at,s.id AS session_id,s.token_hash,s.account_id,s.role_scope,
      s.created_at,s.expires_at,s.revoked_at,json_extract(${field("proof")},'$[0]') AS source_id,
      json_extract(${field("proof")},'$[1]') AS source_purpose,
      ${invitationRow("?", true)} AS invitation,
      CASE WHEN ? THEN ${mode} END AS mode
      FROM command_guards g JOIN student_sessions s ON s.id=? WHERE g.id=?`, invitation, Number(create), c.sessionId, guard),
    sql("DELETE FROM command_guards WHERE id=? RETURNING id", guard),
  );
  return { plan, accountId };
}

export class D1StudentRegistrationStore implements StudentRegistrationStore {
  constructor(private readonly db: GoogleD1) {}

  async execute(c: RegistrationCommand): ReturnType<StudentRegistrationStore["execute"]> {
    let session: Primary;
    let before: Awaited<ReturnType<typeof inspect>>;
    let prepared: ReturnType<typeof prepare>;
    let guard: string;
    try {
      if (!validMagicLoginContext(c) || !nonempty(c.sessionId) || !isMagicLoginHash(c.sessionHash) ||
          c.sessionHash === c.preauthHash || c.sessionHash === c.oldSession?.tokenHash ||
          c.sessionId === c.oldSession?.id || typeof c.name !== "string" || registrationName(c.name) !== c.name) throw new Error();
      session = this.db.withSession("first-primary");
      before = await inspect(session, c);
      if (before.code) return { status: "not-started", code: before.code };
      guard = crypto.randomUUID();
      prepared = prepare(session, c, before, guard);
    } catch { return { status: "not-started", code: "SERVICE_UNAVAILABLE" }; }

    const { plan, accountId } = prepared;
    let results: Awaited<ReturnType<Primary["batch"]>>;
    try { results = await session.batch(plan); }
    catch (error) {
      if (!(error instanceof ConfirmedRegistrationRollback)) return unknown;
      try {
        const after = await inspect(this.db.withSession("first-primary"), c);
        const changed = JSON.stringify(after.row) !== JSON.stringify(before.row);
        return { status: "rolled-back", code: after.code ?? (changed ? invalid : integrity) };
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
          typeof t !== "number" || !Number.isSafeInteger(t) || t < before.p[7] || t >= before.p[8] ||
          row.session_id !== c.sessionId || row.token_hash !== c.sessionHash || row.account_id !== accountId ||
          row.role_scope !== "student" || row.created_at !== t || row.expires_at !== t + 2592000 ||
          row.revoked_at !== null || row.source_id !== before.p[0] || row.source_purpose !== before.p[1] ||
          row.invitation !== before.row.invitation || row.mode !== before.row.mode) return unknown;
      return { status: "committed", sessionId: c.sessionId, sessionHash: c.sessionHash, createdAt: t, expiresAt: t + 2592000 };
    } catch { return unknown; }
  }
}
