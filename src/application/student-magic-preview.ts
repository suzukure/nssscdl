import { hashStudentAuthToken, isCanonicalToken, normalizeStudentEmail } from "./student-auth-primitives";
import { isMagicLoginHash } from "./student-magic-login";

export interface MagicPreviewContext {
  // Same-request Server context after anonymous unsafe validation.
  readonly preauthHash: string;
}

export interface MagicPreviewQuery extends MagicPreviewContext {
  readonly challengeHash: string;
}

export type MagicPreviewResult = { email: string } | {
  code: "AUTH_FLOW_INVALID" | "SERVICE_UNAVAILABLE" | "INTEGRITY_STATE_UNAVAILABLE";
};

export interface StudentMagicPreviewStore {
  read(query: MagicPreviewQuery): Promise<MagicPreviewResult>;
}

const unavailable = { code: "SERVICE_UNAVAILABLE" } as const;

export class StudentMagicPreview {
  constructor(private readonly store: StudentMagicPreviewStore) {}

  async preview(context: MagicPreviewContext, token: string): Promise<MagicPreviewResult> {
    try {
      const { preauthHash } = context;
      if (!isMagicLoginHash(preauthHash)) return unavailable;
      if (typeof token !== "string" || !isCanonicalToken(token)) return { code: "AUTH_FLOW_INVALID" };

      const challengeHash = await hashStudentAuthToken(token);
      const result = await this.store.read({ preauthHash, challengeHash });
      if (Object.keys(result).length !== 1) return unavailable;
      if ("email" in result) {
        const { email } = result;
        return typeof email === "string" && normalizeStudentEmail(email)?.email === email
          ? { email } : unavailable;
      }
      const { code } = result;
      return code === "AUTH_FLOW_INVALID" || code === "INTEGRITY_STATE_UNAVAILABLE"
        ? { code } : unavailable;
    } catch {
      return unavailable;
    }
  }
}
