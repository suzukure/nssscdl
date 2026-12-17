import { hashStudentAuthToken, isCanonicalToken } from "./student-auth-primitives";
import { isMagicLoginHash, type MagicLoginFailure } from "./student-magic-login";

// Verified by the Server for this Request. Never populate from the Client body.
export interface MagicRegisterContext { readonly preauthHash: string }
export interface MagicRegisterCommand extends MagicRegisterContext { readonly challengeHash: string }
export type MagicRegisterFailure = MagicLoginFailure;
export interface StudentMagicRegisterStore {
  execute(command: MagicRegisterCommand): Promise<MagicRegisterFailure |
    (MagicRegisterCommand & { status: "committed" })>;
}
const unavailable = { status: "not-started", code: "SERVICE_UNAVAILABLE" } as const;
const unknown = { status: "unknown", code: "SERVICE_UNAVAILABLE" } as const;

export class StudentMagicRegister {
  constructor(private readonly store: StudentMagicRegisterStore) {}
  async consume(context: MagicRegisterContext, token: string): Promise<MagicRegisterFailure | { status: "committed" }> {
    let command: MagicRegisterCommand;
    try {
      const { preauthHash } = context;
      if (!isMagicLoginHash(preauthHash)) return unavailable;
      if (typeof token !== "string" || !isCanonicalToken(token)) {
        return { status: "not-started", code: "AUTH_FLOW_INVALID" };
      }
      command = Object.freeze({ preauthHash, challengeHash: await hashStudentAuthToken(token) });
    } catch { return unavailable; }
    try {
      const result = await this.store.execute(command);
      if (result.status === "committed") {
        if (Object.keys(result).length !== 3 || result.preauthHash !== command.preauthHash ||
            result.challengeHash !== command.challengeHash) return unknown;
        return { status: "committed" };
      }
      if (Object.keys(result).length !== 2 || !["not-started", "rolled-back"].includes(result.status) ||
          !["AUTH_FLOW_INVALID", "INTEGRITY_STATE_UNAVAILABLE", "SERVICE_UNAVAILABLE"].includes(result.code)) return unknown;
      return { status: result.status, code: result.code };
    } catch { return unknown; }
  }
}
