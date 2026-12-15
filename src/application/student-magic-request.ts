import {
  generateStudentAuthToken, hashStudentAuthToken, isCanonicalToken, normalizeStudentEmail, type NormalizedStudentEmail,
} from "./student-auth-primitives";
import type { StudentSourceRate } from "./student-auth-rate";

export interface StudentTurnstile {
  verify(token: string, platformIp: string): Promise<"verified" | "rejected" | "unavailable">;
}

export interface MagicCommand extends NormalizedStudentEmail {
  readonly preauthHash: string;
  readonly tokenHash: string;
  readonly invitationHash: string | null;
}

export type MagicFailure = {
  status: "not-started" | "unknown" | "rolled-back";
  code: "SERVICE_UNAVAILABLE" | "INTEGRITY_STATE_UNAVAILABLE" | "AUTH_FLOW_INVALID";
};
export type MagicResult = MagicFailure | { status: "suppressed" } |
  { status: "committed"; tokenHash: string; email: string };
export interface StudentMagicStore {
  execute(command: MagicCommand): Promise<MagicResult>;
}

type Outcome = MagicFailure | { status: "suppressed" } |
  { status: "limited"; code: "AUTH_RATE_LIMITED"; retryAfter: number } |
  { status: "not-started"; code: "INVALID_REQUEST" | "AUTH_CHALLENGE_REJECTED" } |
  { status: "committed"; email: string; token: string };

const unavailable = { status: "not-started", code: "SERVICE_UNAVAILABLE" } as const;
const unknown = { status: "unknown", code: "SERVICE_UNAVAILABLE" } as const;

// Server-only. The verified request context is separate from the wire fields.
export class StudentMagicRequest {
  constructor(private readonly rate: Pick<StudentSourceRate, "reserveMagicSource">,
    private readonly turnstile: StudentTurnstile, private readonly store: StudentMagicStore) {}

  async request({ preauthHash, platformIp }: { preauthHash: string; platformIp: string },
    { email, turnstileToken, invitationToken }: { email: string; turnstileToken: string; invitationToken?: string }
  ): Promise<Outcome> {
    const address = typeof email === "string" && normalizeStudentEmail(email);
    if (!address || typeof turnstileToken !== "string" ||
        (invitationToken !== undefined && typeof invitationToken !== "string")) {
      return { status: "not-started", code: "INVALID_REQUEST" };
    }
    if (typeof preauthHash !== "string" || !/^[a-f0-9]{64}$/.test(preauthHash)) return unavailable;
    try {
      const source = await this.rate.reserveMagicSource(platformIp);
      if (source.status === "limited" && Number.isSafeInteger(source.retryAfter) && source.retryAfter > 0) {
        return { status: "limited", code: "AUTH_RATE_LIMITED", retryAfter: source.retryAfter };
      }
      if (source.status === "not-started" || source.status === "rolled-back") {
        return { status: source.status, code: "SERVICE_UNAVAILABLE" };
      }
      if (source.status !== "committed" || Object.keys(source).length !== 1) return unknown;
    } catch {
      return unknown;
    }

    let token: string;
    let command: MagicCommand;
    try {
      const verdict = await this.turnstile.verify(turnstileToken, platformIp);
      if (verdict === "rejected") return { status: "not-started", code: "AUTH_CHALLENGE_REJECTED" };
      if (verdict === "unavailable") return unavailable;
      if (verdict !== "verified") return unknown;
    } catch {
      return unknown;
    }
    try {
      token = generateStudentAuthToken();
      command = Object.freeze({ ...address, preauthHash, tokenHash: await hashStudentAuthToken(token),
        invitationHash: invitationToken && isCanonicalToken(invitationToken)
          ? await hashStudentAuthToken(invitationToken) : null });
    } catch {
      return unavailable;
    }
    try {
      const result = await this.store.execute(command);
      if (result.status === "suppressed") return { status: "suppressed" };
      if (result.status !== "committed") return { status: result.status, code: result.code };
      if (Object.keys(result).length !== 3 || result.tokenHash !== command.tokenHash ||
          typeof result.email !== "string" || normalizeStudentEmail(result.email)?.emailKey !== address.emailKey ||
          result.email !== result.email.trim()) return unknown;
      return { status: "committed", email: result.email, token };
    } catch {
      return unknown;
    }
  }
}
