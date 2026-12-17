import { generateStudentAuthToken, hashStudentAuthToken, isCanonicalToken } from "./student-auth-primitives";

export interface MagicLoginContext {
  // Same-request Server context, never wire fields or an authorization ticket.
  readonly preauthHash: string;
  readonly oldSession: { readonly id: string; readonly tokenHash: string } | null;
}
export interface MagicLoginCommand extends MagicLoginContext {
  readonly challengeHash: string;
  readonly sessionId: string;
  readonly sessionHash: string;
}
export type MagicLoginFailure = {
  status: "not-started" | "rolled-back" | "unknown";
  code: "AUTH_FLOW_INVALID" | "INTEGRITY_STATE_UNAVAILABLE" | "SERVICE_UNAVAILABLE";
};
export type MagicLoginCommit = {
  status: "committed"; sessionId: string; sessionHash: string; createdAt: number; expiresAt: number;
};
export interface StudentMagicLoginStore {
  execute(command: MagicLoginCommand): Promise<MagicLoginFailure | MagicLoginCommit>;
}
const unavailable = { status: "not-started", code: "SERVICE_UNAVAILABLE" } as const;
const unknown = { status: "unknown", code: "SERVICE_UNAVAILABLE" } as const;
export function isMagicLoginHash(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
}
export function validMagicLoginContext(c: MagicLoginContext): boolean {
  return isMagicLoginHash(c.preauthHash) && (c.oldSession === null ||
    (!!c.oldSession && typeof c.oldSession.id === "string" && !!c.oldSession.id &&
      isMagicLoginHash(c.oldSession.tokenHash)));
}

// Non-public. HTTP session co-presence policy must be decided before HTTP composition.
export class StudentMagicLogin {
  constructor(private readonly store: StudentMagicLoginStore) {}
  async consume(context: MagicLoginContext, token: string): Promise<MagicLoginFailure |
    { status: "committed"; token: string; expiresAt: number }> {
    let command: MagicLoginCommand;
    let sessionToken: string;
    try {
      if (!validMagicLoginContext(context)) return unavailable;
      if (typeof token !== "string" || !isCanonicalToken(token)) {
        return { status: "not-started", code: "AUTH_FLOW_INVALID" };
      }
      const { preauthHash, oldSession } = context;
      const target = oldSession === null ? null : Object.freeze({ id: oldSession.id, tokenHash: oldSession.tokenHash });
      sessionToken = generateStudentAuthToken();
      const challengeHash = await hashStudentAuthToken(token);
      const sessionHash = await hashStudentAuthToken(sessionToken);
      if ([challengeHash, preauthHash, target?.tokenHash].includes(sessionHash)) return unavailable;
      command = Object.freeze({
        preauthHash, oldSession: target,
        challengeHash, sessionHash, sessionId: crypto.randomUUID(),
      });
    } catch { return unavailable; }
    try {
      const result = await this.store.execute(command);
      if (result.status !== "committed") {
        if (result.status === "unknown" || !["not-started", "rolled-back"].includes(result.status) ||
            !["AUTH_FLOW_INVALID", "INTEGRITY_STATE_UNAVAILABLE", "SERVICE_UNAVAILABLE"].includes(result.code)) return unknown;
        return { status: result.status, code: result.code };
      }
      if (Object.keys(result).length !== 5 || result.sessionId !== command.sessionId ||
          result.sessionHash !== command.sessionHash || !Number.isSafeInteger(result.createdAt) ||
          !Number.isSafeInteger(result.expiresAt) || result.expiresAt !== result.createdAt + 2592000) return unknown;
      return { status: "committed", token: sessionToken, expiresAt: result.expiresAt };
    } catch { return unknown; }
  }
}
