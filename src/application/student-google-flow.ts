import { createStudentPkceChallenge, generateStudentAuthToken, hashStudentAuthToken, isCanonicalToken } from "./student-auth-primitives";
import type { StudentSourceRate } from "./student-auth-rate";

interface Browser {
  readonly preauthHash: string;
  readonly platformIp: string;
}

interface Binding {
  readonly preauthHash: string;
  readonly stateHash: string;
  readonly redirectUri: string;
}

export interface GoogleClaimTimes {
  readonly claimedAt: number;
  readonly createdAt: number;
  readonly expiresAt: number;
  readonly invitationHash: string | null;
  readonly browserCreatedAt: number;
  readonly browserExpiresAt: number;
}

export type GoogleCommand = Binding & (
  | { kind: "start"; id: string; nonceHash: string; verifier: string; invitationHash: string | null }
  | { kind: "terminate"; id: string; nonceHash: string; verifier: string; original?: GoogleClaimTimes }
  | { kind: "code" | "error" }
);

export type GoogleFailure = {
  status: "not-started" | "rolled-back" | "unknown";
  code: "AUTH_FLOW_INVALID" | "INTEGRITY_STATE_UNAVAILABLE" | "SERVICE_UNAVAILABLE";
};

export type GoogleCommit =
  | { status: "committed"; kind: "terminate" }
  | { status: "committed"; kind: "start" }
  | { status: "committed"; kind: "error" }
  | { status: "committed"; kind: "code"; id: string; nonceHash: string; verifier: string; redirectUri: string; original: GoogleClaimTimes };

export interface StudentGoogleStore {
  execute(command: GoogleCommand): Promise<GoogleCommit | GoogleFailure>;
}

type Outcome = GoogleFailure | { status: "limited"; retryAfter: number } |
  Exclude<GoogleCommit, { kind: "start" | "terminate" | "code" }> |
  (Extract<GoogleCommit, { kind: "code" }> & { stateHash: string }) |
  { status: "committed"; kind: "start"; state: string; nonce: string; challenge: string; redirectUri: string };

const unavailable = { status: "not-started", code: "SERVICE_UNAVAILABLE" } as const;
const unknown = { status: "unknown", code: "SERVICE_UNAVAILABLE" } as const;

// Server only. Browser is the verified context of this request, never the wire body.
export class StudentGoogleFlow {
  constructor(private readonly rate: Pick<StudentSourceRate, "reserveGoogleSource">,
    private readonly store: StudentGoogleStore, private readonly redirectUri: string) {}

  start(browser: Browser, invitationToken?: string) {
    return this.run(browser, { kind: "start", invitationToken });
  }

  callback(browser: Browser, kind: "code" | "error", state: string) {
    return this.run(browser, { kind, state });
  }

  private async run({ preauthHash, platformIp }: Browser,
    input: { kind: "start"; invitationToken?: string } | { kind: "code" | "error"; state: string }): Promise<Outcome> {
    const redirectUri = this.redirectUri;
    try {
      const url = new URL(redirectUri);
      if (url.protocol !== "https:" || redirectUri !== url.origin + "/api/auth/student/google/callback" ||
          typeof preauthHash !== "string" || !/^[a-f0-9]{64}$/.test(preauthHash)) return unavailable;
      if (input.kind !== "start" && !isCanonicalToken(input.state)) {
        return { status: "not-started", code: "AUTH_FLOW_INVALID" };
      }
    } catch {
      return unavailable;
    }

    try {
      const reservation = await this.rate.reserveGoogleSource(platformIp);
      if (reservation.status === "limited") return { status: "limited", retryAfter: reservation.retryAfter };
      if (reservation.status === "not-started" || reservation.status === "rolled-back") {
        return { status: reservation.status, code: "SERVICE_UNAVAILABLE" };
      }
      if (reservation.status !== "committed" || Object.keys(reservation).length !== 1) return unknown;
    } catch {
      return unknown;
    }

    let command: GoogleCommand;
    let materials: Extract<Outcome, { kind: "start" }> | undefined;
    try {
      if (input.kind === "start") {
        const state = generateStudentAuthToken();
        const nonce = generateStudentAuthToken();
        const verifier = generateStudentAuthToken();
        command = {
          kind: "start", id: crypto.randomUUID(), preauthHash, redirectUri, verifier,
          stateHash: await hashStudentAuthToken(state), nonceHash: await hashStudentAuthToken(nonce),
          invitationHash: input.invitationToken && isCanonicalToken(input.invitationToken)
            ? await hashStudentAuthToken(input.invitationToken) : null,
        };
        materials = { status: "committed", kind: "start", state, nonce, redirectUri,
          challenge: await createStudentPkceChallenge(verifier) };
      } else {
        command = { kind: input.kind, preauthHash, redirectUri, stateHash: await hashStudentAuthToken(input.state) };
      }
    } catch {
      return unavailable;
    }

    try {
      const result = await this.store.execute(command);
      if (result.status !== "committed") return { status: result.status, code: result.code };
      if (result.kind !== input.kind) return unknown;
      if (result.kind === "start") return materials ?? unknown;
      if (result.kind === "error") return { status: "committed", kind: "error" };
      if (result.redirectUri !== redirectUri || typeof result.id !== "string" || !result.id ||
          typeof result.nonceHash !== "string" || !/^[a-f0-9]{64}$/.test(result.nonceHash) ||
          typeof result.verifier !== "string" || !isCanonicalToken(result.verifier)) return unknown;
      const times = result.original;
      if (!times || ![times.createdAt, times.expiresAt, times.claimedAt, times.browserCreatedAt,
        times.browserExpiresAt].every(Number.isSafeInteger) || times.expiresAt !== times.createdAt + 600 ||
        times.browserExpiresAt !== times.browserCreatedAt + 1800 ||
        times.claimedAt < Math.max(times.createdAt, times.browserCreatedAt) ||
        times.claimedAt >= Math.min(times.expiresAt, times.browserExpiresAt) ||
        !(times.invitationHash === null || (typeof times.invitationHash === "string" && /^[a-f0-9]{64}$/.test(times.invitationHash)))) return unknown;
      return { status: "committed", kind: "code", id: result.id, redirectUri,
        stateHash: command.stateHash, nonceHash: result.nonceHash, verifier: result.verifier, original: { ...times } };
    } catch {
      return unknown;
    }
  }
}
