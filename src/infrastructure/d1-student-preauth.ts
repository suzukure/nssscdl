import { StudentAccessError } from "../application/student-access-guard";
import type { PreauthIssue, StudentPreauthStore } from "../application/student-preauth";

interface Statement {
  bind(...values: unknown[]): Statement;
  all<T>(): Promise<{ success: boolean; results: T[] }>;
}

interface PreauthD1 {
  withSession(constraint: "first-primary"): {
    prepare(query: string): Statement;
    batch(statements: Statement[]): Promise<{ success: boolean; results: unknown[] }[]>;
  };
}

// Explicit evidence only. A rejected D1 promise or error message alone
// cannot certify Rollback (including a lost response after Commit).
export class ConfirmedPreauthRollback extends Error {}

const now = "CAST(strftime('%s','now') AS INTEGER)";
interface Row {
  created_at: number;
  expires_at: number;
  evaluated_at: number;
}

function validRow(row: Row): boolean {
  return !!row && Number.isSafeInteger(row.created_at) && Number.isSafeInteger(row.expires_at) &&
    Number.isSafeInteger(row.evaluated_at) && row.expires_at === row.created_at + 1800;
}

export class D1StudentPreauthStore implements StudentPreauthStore {
  constructor(private readonly db: PreauthD1) {}

  async active(hash: string): Promise<boolean> {
    let rows: Row[];
    try {
      const result = await this.db.withSession("first-primary").prepare(
        `SELECT created_at, expires_at, ${now} AS evaluated_at
         FROM student_auth_preauth WHERE token_hash = ?`).bind(hash).all<Row>();
      if (result.success !== true || !Array.isArray(result.results)) throw new Error();
      rows = result.results;
    } catch {
      throw new StudentAccessError("SERVICE_UNAVAILABLE");
    }
    if (rows.length === 0) return false;
    const row = rows[0];
    if (rows.length !== 1 || !validRow(row)) throw new StudentAccessError("INTEGRITY_STATE_UNAVAILABLE");
    return row.created_at <= row.evaluated_at && row.evaluated_at < row.expires_at;
  }

  async issue(hash: string): Promise<PreauthIssue> {
    let session: ReturnType<PreauthD1["withSession"]>;
    let plan: Statement[];
    try {
      const id = crypto.randomUUID();
      session = this.db.withSession("first-primary");
      plan = [
        session.prepare(`INSERT INTO command_guards(id,captured_at,expected_read_set,ok)
          VALUES (?,${now},'[]',1)`).bind(id),
        session.prepare(`INSERT INTO student_auth_preauth(token_hash,created_at,expires_at)
          SELECT ?, captured_at, captured_at + 1800 FROM command_guards WHERE id = ?`).bind(hash, id),
        session.prepare(`UPDATE command_guards SET ok = CASE WHEN changes() = 1 AND EXISTS (
          SELECT 1 FROM student_auth_preauth WHERE token_hash = ? AND created_at = captured_at
            AND expires_at = captured_at + 1800 AND created_at <= ${now} AND ${now} < expires_at
          ) THEN 1 ELSE 0 END WHERE id = ?`).bind(hash, id),
        session.prepare(`SELECT created_at, expires_at, ${now} AS evaluated_at
          FROM student_auth_preauth WHERE token_hash = ?`).bind(hash),
        session.prepare("DELETE FROM command_guards WHERE id = ?").bind(id),
      ];
    } catch {
      return { status: "not-started" };
    }
    try {
      const results = await session.batch(plan);
      if (!Array.isArray(results) || results.length !== plan.length ||
          !Array.from(results).every((item) => item?.success === true)) return { status: "unknown" };
      const rows = results[3].results;
      const row = rows[0] as Row;
      if (!Array.isArray(rows) || rows.length !== 1 || !validRow(row) ||
          row.evaluated_at < row.created_at || row.evaluated_at >= row.expires_at) return { status: "unknown" };
      return { status: "committed", expiresAt: row.expires_at };
    } catch (error) {
      return { status: error instanceof ConfirmedPreauthRollback ? "rolled-back" : "unknown" };
    }
  }
}
