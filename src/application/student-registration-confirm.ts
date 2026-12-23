import { generateStudentAuthToken, hashStudentAuthToken } from "./student-auth-primitives";
import { validMagicLoginContext, type MagicLoginCommit, type MagicLoginContext, type MagicLoginFailure } from "./student-magic-login";

export interface RegistrationCommand extends MagicLoginContext {
  readonly name: string;
  readonly sessionId: string;
  readonly sessionHash: string;
}
export interface StudentRegistrationStore {
  execute(command: RegistrationCommand): Promise<MagicLoginCommit | MagicLoginFailure>;
}

const unavailable = { status: "not-started", code: "SERVICE_UNAVAILABLE" } as const;
const unknown = { status: "unknown", code: "SERVICE_UNAVAILABLE" } as const;

export function registrationName(input: unknown): string | null {
  if (typeof input !== "string" || /[\p{Cc}\p{Cs}]/u.test(input)) return null;
  const name = input.trim();
  return name && [...name].length <= 100 ? name : null;
}

export class StudentRegistrationConfirm {
  constructor(private readonly store: StudentRegistrationStore) {}

  // The caller supplies the same-request verified Browser and optionally identified old Session.
  async confirm(context: MagicLoginContext, input: unknown): Promise<MagicLoginFailure |
    { status: "not-started"; code: "INVALID_REQUEST" } |
    { status: "committed"; token: string; expiresAt: number }> {
    let command: RegistrationCommand;
    let token: string;
    try {
      if (!validMagicLoginContext(context)) return unavailable;
      const name = registrationName(input);
      if (name === null) return { status: "not-started", code: "INVALID_REQUEST" };
      const { preauthHash, oldSession } = context;
      const target = oldSession && Object.freeze({ id: oldSession.id, tokenHash: oldSession.tokenHash });
      token = generateStudentAuthToken();
      const sessionHash = await hashStudentAuthToken(token);
      const sessionId = crypto.randomUUID();
      if (sessionHash === preauthHash || sessionHash === target?.tokenHash || sessionId === target?.id) return unavailable;
      command = Object.freeze({ preauthHash, oldSession: target, name, sessionId, sessionHash });
    } catch { return unavailable; }

    try {
      const result = await this.store.execute(command);
      if (result.status === "committed") {
        if (Object.keys(result).length !== 5 || result.sessionId !== command.sessionId ||
            result.sessionHash !== command.sessionHash || !Number.isSafeInteger(result.createdAt) ||
            !Number.isSafeInteger(result.expiresAt) || result.expiresAt !== result.createdAt + 2592000) return unknown;
        return { status: "committed", token, expiresAt: result.expiresAt };
      }
      if (Object.keys(result).length !== 2 || !["not-started", "rolled-back"].includes(result.status) ||
          !["AUTH_FLOW_INVALID", "INTEGRITY_STATE_UNAVAILABLE", "SERVICE_UNAVAILABLE"].includes(result.code)) return unknown;
      return { status: result.status, code: result.code };
    } catch { return unknown; }
  }
}
