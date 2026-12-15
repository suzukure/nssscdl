import { hashStudentAuthSourceKey, hashStudentMagicDestinationKey } from "../application/student-auth-primitives";
import {
  initialStudentAuthLimits, type StudentAuthLimits, type StudentRateOutcome, type StudentSourceRate,
} from "../application/student-auth-rate";

interface Statement {
  bind(...values: unknown[]): Statement;
}
interface Result {
  success: boolean;
  error?: string;
  results: unknown[];
}
interface Preparation<S> {
  prepare(sql: string): { bind(...values: unknown[]): S };
}
interface Primary extends Preparation<Statement> {
  batch(plan: Statement[]): Promise<Result[]>;
}
interface RateD1 {
  withSession(constraint: "first-primary"): Primary;
}

// Reserved for explicit evidence. No mapping from D1 messages or error codes.
export class ConfirmedStudentRateRollback extends Error {}

type Bucket = "magic_source" | "google_source" | "magic_destination";
type Window = [seconds: number, limit: number];

function windows(bucket: Bucket, limits: StudentAuthLimits): Window[] {
  const config = { ...limits };
  const fields = Object.keys(initialStudentAuthLimits) as (keyof StudentAuthLimits)[];
  if (Object.keys(config).length !== fields.length ||
      fields.some(key => !Number.isSafeInteger(config[key]) || config[key] < 1)) throw new Error();
  switch (bucket) {
    case "google_source": return [[60, config.googleMinute]];
    case "magic_source": return [[60, config.magicMinute], [3600, config.magicHour]];
    case "magic_destination": return [
      [60, config.destinationMinute], [3600, config.destinationHour], [86400, config.destinationDay],
    ];
  }
}

function checkSource(ip: string) {
  if (typeof ip !== "string" || !/^[0-9a-f:.]+$/.test(ip)) throw new Error();
  const host = ip.includes(":") ? `[${ip}]` : ip;
  if (new URL("https://" + host).hostname !== host || !ip.includes(":") && !/^\d+(\.\d+){3}$/.test(ip)) {
    throw new Error();
  }
}

// The Nth newest event expires exactly when fewer than N remain, even
// after lowering N. Recheck the same pre-insert set at the end of the batch.
function ratePart<S>(session: Preparation<S>, bucket: Bucket, hash: string, rules: Window[]) {
  const id = crypto.randomUUID();
  const waits = rules.map(([seconds]) => `coalesce((
    SELECT accepted_at + ${seconds} - g.captured_at FROM student_auth_rate_events
    WHERE bucket = ? AND key_hash = ? AND id <> g.id
      AND accepted_at > g.captured_at - ${seconds} AND accepted_at <= g.captured_at
    ORDER BY accepted_at DESC LIMIT 1 OFFSET ?
  ),0)`);
  const wait = `CAST(max(0,${waits.join(",")}) AS TEXT)`;
  const params = rules.flatMap(([, limit]) => [bucket, hash, limit - 1]);
  const sql = (query: string, ...values: unknown[]) => session.prepare(query).bind(...values);
  const identity = `EXISTS (SELECT 1 FROM student_auth_rate_events e
    WHERE e.id = g.id AND e.bucket = ? AND e.key_hash = ? AND e.accepted_at = g.captured_at)`;
  const before = [
    sql(`INSERT INTO command_guards(id,captured_at,expected_read_set,ok)
      VALUES (?,CAST(strftime('%s','now') AS INTEGER),'',CASE WHEN EXISTS (
        SELECT 1 FROM student_auth_rate_events WHERE id = ?) THEN 0 ELSE 1 END)`, id, id),
    sql(`UPDATE command_guards AS g SET expected_read_set = ${wait} WHERE id = ?`, ...params, id),
    sql(`INSERT INTO student_auth_rate_events(id,bucket,key_hash,accepted_at)
      SELECT id,?,?,captured_at FROM command_guards WHERE id = ? AND expected_read_set = '0'`, bucket, hash, id),
    sql(`UPDATE command_guards AS g SET ok = CASE WHEN
      changes() = (expected_read_set = '0') AND ${identity} = (expected_read_set = '0')
      THEN 1 ELSE 0 END WHERE id = ?`, bucket, hash, id),
  ];
  const after = [
    sql(`UPDATE command_guards AS g SET ok = CASE WHEN expected_read_set = ${wait}
      AND ${identity} = (expected_read_set = '0')
      AND (SELECT count(*) FROM student_auth_rate_events WHERE id = g.id) = (expected_read_set = '0')
      THEN 1 ELSE 0 END WHERE id = ?`, ...params, bucket, hash, id),
    sql(`SELECT id,captured_at,CAST(expected_read_set AS INTEGER) AS retry_after,
      ${identity} AS saved FROM command_guards AS g WHERE id = ?`, bucket, hash, id),
    sql("DELETE FROM command_guards WHERE id = ?", id),
  ];
  function outcome(results: Result[], size: number): StudentRateOutcome {
    if (!Array.isArray(results) || results.length !== size ||
        !Array.from(results).every(r => r?.success === true && r.error === undefined && Array.isArray(r.results))) return { status: "unknown" };
    const rows = results[size - 2].results;
    const row = rows[0] as { id: string; captured_at: number; retry_after: number; saved: number };
    if (rows.length !== 1 || row?.id !== id || !Number.isSafeInteger(row.captured_at) || row.captured_at < 0 ||
        !Number.isSafeInteger(row.retry_after) || row.retry_after < 0 || row.retry_after > rules.at(-1)![0] ||
        row.saved !== Number(row.retry_after === 0)) return { status: "unknown" };
    return row.saved ? { status: "committed" } : { status: "limited", retryAfter: row.retry_after };
  }
  return { id, before, after, outcome };
}

// Compose on the caller's first-primary session. All following writes must
// select from the accepted guard. Only the enclosing Command can commit.
export async function prepareMagicDestination<S>(session: Preparation<S>, email: string,
  limits: StudentAuthLimits = initialStudentAuthLimits) {
  try {
    if (typeof email !== "string") throw new Error();
    const rules = windows("magic_destination", limits);
    const part = ratePart(session, "magic_destination", await hashStudentMagicDestinationKey(email), rules);
    return {
      acceptedGuard: "SELECT captured_at FROM command_guards WHERE id = ? AND expected_read_set = '0' AND ok = 1",
      guardId: part.id,
      compose(first: S, ...rest: S[]) {
        const plan = [...part.before, first, ...rest, ...part.after];
        return {
          plan, consumerStart: part.before.length, rateReceipt: plan.length - 2,
          outcome: (results: Result[]) => part.outcome(results, plan.length),
        };
      },
    };
  } catch {
    return null;
  }
}

export class D1StudentSourceRate implements StudentSourceRate {
  constructor(private readonly db: RateD1, private readonly limits: StudentAuthLimits = initialStudentAuthLimits) {}

  reserveMagicSource(ip: string) {
    return this.#reserve(ip, "magic_source");
  }

  reserveGoogleSource(ip: string) {
    return this.#reserve(ip, "google_source");
  }

  async #reserve(ip: string, bucket: "magic_source" | "google_source"): Promise<StudentRateOutcome> {
    let session: Primary;
    let part: ReturnType<typeof ratePart<Statement>>;
    let plan: Statement[];
    try {
      checkSource(ip);
      const rules = windows(bucket, this.limits);
      const hash = await hashStudentAuthSourceKey(ip);
      session = this.db.withSession("first-primary");
      part = ratePart(session, bucket, hash, rules);
      plan = [...part.before, ...part.after];
    } catch {
      return { status: "not-started" };
    }
    let results: Result[];
    try {
      results = await session.batch(plan);
    } catch (error) {
      return { status: error instanceof ConfirmedStudentRateRollback ? "rolled-back" : "unknown" };
    }
    try {
      return part.outcome(results, plan.length);
    } catch {
      return { status: "unknown" };
    }
  }
}
