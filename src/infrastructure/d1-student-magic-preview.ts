import { normalizeStudentEmail } from "../application/student-auth-primitives";
import { isMagicLoginHash } from "../application/student-magic-login";
import type { MagicPreviewQuery, MagicPreviewResult, StudentMagicPreviewStore } from "../application/student-magic-preview";

interface Statement {
  bind(...values: unknown[]): Statement;
  all(): Promise<{ success: boolean; error?: string; results: unknown[] }>;
}

interface MagicPreviewD1 {
  withSession(constraint: "first-primary"): { prepare(sql: string): Statement };
}

const now = "CAST(strftime('%s','now') AS INTEGER)";
const unavailable = { code: "SERVICE_UNAVAILABLE" } as const;
const invalid = { code: "AUTH_FLOW_INVALID" } as const;
const integrity = { code: "INTEGRITY_STATE_UNAVAILABLE" } as const;

function fixedLifetime(created: unknown, expires: unknown, seconds: number): boolean {
  return Number.isSafeInteger(created) && Number.isSafeInteger(expires) &&
    expires === Number(created) + seconds;
}

export class D1StudentMagicPreviewStore implements StudentMagicPreviewStore {
  constructor(private readonly db: MagicPreviewD1) {}

  async read(query: MagicPreviewQuery): Promise<MagicPreviewResult> {
    try {
      const { preauthHash, challengeHash } = query;
      if (!isMagicLoginHash(preauthHash) || !isMagicLoginHash(challengeHash)) return unavailable;
      const result = await this.db.withSession("first-primary").prepare(
        `SELECT ${now} AS evaluated_at,
           p.token_hash AS preauth_hash, p.created_at AS preauth_created_at, p.expires_at AS preauth_expires_at,
           m.token_hash AS challenge_hash, m.purpose, m.created_at, m.expires_at,
           m.consumed_at, m.superseded_at, m.email, m.email_key
         FROM (SELECT 1)
         LEFT JOIN student_auth_preauth p ON p.token_hash = ?
         LEFT JOIN student_magic_challenges m ON m.token_hash = ?`
      ).bind(preauthHash, challengeHash).all();
      if (result.success !== true || result.error !== undefined ||
          !Array.isArray(result.results) || result.results.length !== 1) return unavailable;

      const row = result.results[0] as Record<string, unknown>;
      if (!Number.isSafeInteger(row.evaluated_at) ||
          (row.preauth_hash !== null && row.preauth_hash !== preauthHash) ||
          (row.challenge_hash !== null && row.challenge_hash !== challengeHash)) return unavailable;

      const t = Number(row.evaluated_at);
      if (row.preauth_hash === null) return invalid;
      if (!fixedLifetime(row.preauth_created_at, row.preauth_expires_at, 1800)) return integrity;
      if (t < Number(row.preauth_created_at) || t >= Number(row.preauth_expires_at)) return invalid;

      if (row.challenge_hash === null) return invalid;
      if (typeof row.purpose !== "string") return integrity;
      if (row.purpose !== "student_magic_login" && row.purpose !== "student_magic_register") return invalid;
      if (!fixedLifetime(row.created_at, row.expires_at, 900) ||
          (row.consumed_at !== null && !Number.isSafeInteger(row.consumed_at)) ||
          (row.superseded_at !== null && !Number.isSafeInteger(row.superseded_at))) return integrity;
      if (row.consumed_at !== null || row.superseded_at !== null ||
          t < Number(row.created_at) || t >= Number(row.expires_at)) return invalid;

      const address = typeof row.email === "string" ? normalizeStudentEmail(row.email) : null;
      if (!address || address.email !== row.email || address.emailKey !== row.email_key) return integrity;
      return { email: address.email };
    } catch {
      return unavailable;
    }
  }
}
