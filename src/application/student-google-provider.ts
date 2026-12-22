import { hashStudentAuthToken, type NormalizedStudentEmail } from "./student-auth-primitives";
import { StudentGoogleFlow, type GoogleCommit, type StudentGoogleStore } from "./student-google-flow";
import type { StudentSourceRate } from "./student-auth-rate";

export type Claim = Extract<GoogleCommit, { kind: "code" }>;
type Start = Extract<Awaited<ReturnType<StudentGoogleFlow["start"]>>, { kind: "start" }>;
type Browser = Parameters<StudentGoogleFlow["start"]>[0];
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
    private readonly oidc: StudentOidc) {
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
  async callback(browser: Browser, state: string, code: string) {
    if (typeof code !== "string" || !code.trim()) return { status: "not-started", code: "AUTH_FLOW_INVALID" } as const;
    const preauthHash = browser.preauthHash;
    const claim = await this.flow.callback(browser, "code", state);
    if (claim.status !== "committed") return claim;
    if (claim.kind !== "code") return unknown;
    let result: Awaited<ReturnType<StudentOidc["exchange"]>>;
    try {
      result = await this.oidc.exchange(claim, code);
    } catch {
      result = { code: "AUTH_PROVIDER_UNAVAILABLE" };
    }
    if ("identity" in result) return { status: "prepared", id: claim.id, identity: result.identity } as const;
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
}
const unknown = { status: "unknown", code: "SERVICE_UNAVAILABLE" } as const;
