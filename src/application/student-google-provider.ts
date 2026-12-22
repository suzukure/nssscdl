import { generateStudentAuthToken, hashStudentAuthToken, normalizeStudentEmail, type NormalizedStudentEmail } from "./student-auth-primitives";
import { StudentGoogleFlow, type GoogleClaimTimes, type GoogleCommand, type GoogleCommit, type GoogleFailure, type StudentGoogleStore } from "./student-google-flow";
import type { StudentSourceRate } from "./student-auth-rate";
import { validMagicLoginContext, type MagicLoginContext } from "./student-magic-login";

export type Claim = Omit<Extract<GoogleCommit, { kind: "code" }>, "original">;
type Start = Extract<Awaited<ReturnType<StudentGoogleFlow["start"]>>, { kind: "start" }>;
type Browser = Parameters<StudentGoogleFlow["start"]>[0];

export interface GoogleConsumeCommand extends MagicLoginContext {
  readonly claim: Extract<GoogleCommand, { kind: "terminate" }> & { original: GoogleClaimTimes };
  readonly identity: { issuer: string; subject: string; verifiedEmail: NormalizedStudentEmail };
  readonly sessionId: string;
  readonly sessionHash: string;
}

export type GoogleConsumeCommit =
  | { status: "committed"; kind: "login"; sessionId: string; sessionHash: string; createdAt: number; expiresAt: number }
  | { status: "committed"; kind: "proof"; sourceId: string; createdAt: number; expiresAt: number };
export interface StudentGoogleConsumeStore {
  execute(command: GoogleConsumeCommand): Promise<GoogleConsumeCommit | GoogleFailure>;
}

export interface StudentOidc {
  readonly redirectUri: string;
  authorization(start: Start): string;
  exchange(claim: Claim, code: string): Promise<
    { identity: { issuer: string; subject: string; verifiedEmail: NormalizedStudentEmail } } |
    { code: "AUTH_FLOW_INVALID" | "AUTH_PROVIDER_UNAVAILABLE" }>;
}

// Internal only. A prepared identity is neither a login nor registration authority.
export class StudentGoogleProvider {
  private readonly flow: StudentGoogleFlow;
  constructor(rate: Pick<StudentSourceRate, "reserveGoogleSource">, private readonly store: StudentGoogleStore,
    private readonly oidc: StudentOidc, private readonly consumeStore: StudentGoogleConsumeStore) {
    this.flow = new StudentGoogleFlow(rate, store, oidc.redirectUri);
  }

  async start(browser: Browser, invitation?: string) {
    const result = await this.flow.start(browser, invitation);
    if (result.status !== "committed") return result;
    if (result.kind === "start") {
      try {
        return { status: "started", authorizationUrl: this.oidc.authorization(result) } as const;
      } catch {
        return { status: "committed", code: "SERVICE_UNAVAILABLE" } as const;
      }
    }
    return unknown;
  }

  // Wire shape and Browser context validated by the future HTTP caller.
  async callback(browser: Browser, state: string, code: string, oldSession: MagicLoginContext["oldSession"] = null) {
    const target = oldSession && { id: oldSession.id, tokenHash: oldSession.tokenHash };
    if (typeof code !== "string" || !code.trim()) return { status: "not-started", code: "AUTH_FLOW_INVALID" } as const;
    const preauthHash = browser.preauthHash;
    const claim = await this.flow.callback(browser, "code", state);
    if (claim.status !== "committed") return claim;
    if (claim.kind !== "code") return unknown;
    let result: Awaited<ReturnType<StudentOidc["exchange"]>>;
    try {
      result = await this.oidc.exchange({ status: claim.status, kind: claim.kind, id: claim.id,
        redirectUri: claim.redirectUri, verifier: claim.verifier, nonceHash: claim.nonceHash }, code);
    } catch {
      result = { code: "AUTH_PROVIDER_UNAVAILABLE" };
    }
    if ("identity" in result) {
      return this.consume({ kind: "terminate", preauthHash, stateHash: claim.stateHash, id: claim.id,
        redirectUri: claim.redirectUri, verifier: claim.verifier, nonceHash: claim.nonceHash,
        original: claim.original }, target, result.identity);
    }
    let stateHash: string;
    try {
      stateHash = await hashStudentAuthToken(state);
    } catch {
      return { status: "not-started", code: "SERVICE_UNAVAILABLE" } as const;
    }
    try {
      const end = await this.store.execute({ kind: "terminate", preauthHash, stateHash, id: claim.id,
        redirectUri: claim.redirectUri, verifier: claim.verifier, nonceHash: claim.nonceHash });
      if (end.status !== "committed") return { status: end.status, code: end.code };
      if (end.kind === "terminate") return { status: "terminated", code: result.code } as const;
    } catch {
      return unknown;
    }
    return unknown;
  }

  private async consume(claim: GoogleConsumeCommand["claim"], oldSession: MagicLoginContext["oldSession"],
    identity: GoogleConsumeCommand["identity"]) {
    let command: GoogleConsumeCommand;
    let token: string;
    try {
      const context = { preauthHash: claim.preauthHash, oldSession };
      const { issuer, subject, verifiedEmail } = identity;
      const email = normalizeStudentEmail(verifiedEmail.email);
      if (!validMagicLoginContext(context) || typeof issuer !== "string" || !issuer.trim() ||
          typeof subject !== "string" || !subject.trim() || !email ||
          email.email !== verifiedEmail.email || email.emailKey !== verifiedEmail.emailKey) throw new Error();
      token = generateStudentAuthToken();
      const sessionHash = await hashStudentAuthToken(token);
      const sessionId = crypto.randomUUID();
      if (sessionId === oldSession?.id ||
          [claim.preauthHash, claim.stateHash, claim.nonceHash, oldSession?.tokenHash].includes(sessionHash)) throw new Error();
      command = { ...context, claim, identity: { issuer, subject, verifiedEmail: email }, sessionId, sessionHash };
    } catch {
      return this.finishFailedConsume(claim, { status: "not-started", code: "SERVICE_UNAVAILABLE" });
    }
    try {
      const result = await this.consumeStore.execute(command);
      if (knownFailure(result)) {
        return this.finishFailedConsume(claim, { status: result.status, code: result.code });
      }
      if (result.status !== "committed" || !Number.isSafeInteger(result.createdAt) ||
          result.createdAt < claim.original.claimedAt ||
          result.createdAt >= Math.min(claim.original.expiresAt, claim.original.browserExpiresAt)) return unknown;
      if (result.kind === "proof" && Object.keys(result).length === 5 && result.sourceId === claim.id &&
          result.expiresAt === Math.min(claim.original.expiresAt, claim.original.browserExpiresAt)) {
        return { status: "committed", kind: "proof" } as const;
      }
      if (result.kind === "login" && Object.keys(result).length === 6 && result.sessionId === command.sessionId &&
          result.sessionHash === command.sessionHash && result.expiresAt === result.createdAt + 2592000) {
        return { status: "committed", kind: "login", token, expiresAt: result.expiresAt } as const;
      }
    } catch {
      return unknown;
    }
    return unknown;
  }

  private async finishFailedConsume(claim: GoogleConsumeCommand["claim"], consumeFailure: GoogleFailure) {
    // Keep the independent observations even if verifier erasure has an unknown outcome.
    try {
      const end = await this.store.execute(claim);
      if (end.status === "committed" && end.kind === "terminate") return { ...consumeFailure, consumeFailure };
      if (knownFailure(end)) {
        return { status: end.status, code: end.code, consumeFailure };
      }
    } catch {
      return { ...unknown, consumeFailure };
    }
    return { ...unknown, consumeFailure };
  }
}

function knownFailure(result: GoogleFailure | GoogleCommit | GoogleConsumeCommit): result is GoogleFailure {
  return (result.status === "not-started" || result.status === "rolled-back") &&
    ["AUTH_FLOW_INVALID", "INTEGRITY_STATE_UNAVAILABLE", "SERVICE_UNAVAILABLE"].includes(result.code);
}
const unknown = { status: "unknown", code: "SERVICE_UNAVAILABLE" } as const;
