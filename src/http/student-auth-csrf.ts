import { StudentAccessError, type StudentSessionResolver } from "../application/student-access-guard";
import { deriveStudentPreauthCsrfToken, generateStudentAuthToken, hashStudentAuthToken,
  isCanonicalToken } from "../application/student-auth-primitives";
import type { StudentPreauthStore } from "../application/student-preauth";
import { studentCookie } from "../infrastructure/student-session-cookie";
import { errorResponse } from "./application-error";
import { canonicalStudentOrigin, constantTimeEqual, unsafeStudentOrigin } from "./student-session-csrf";
import { csrfGet, sessionCsrf } from "./student-session-csrf-get";

const name = "__Host-student_preauth";

// Isolated only. #896 continues to use its own Session-only adapter.
export class StudentAuthCsrfHttpAdapter {
  constructor(private readonly guard: StudentSessionResolver,
    private readonly store: StudentPreauthStore,
    private readonly applicationOrigin: string | undefined) {}

  private async lookup(request: Request) {
    const cookie = studentCookie(request, name);
    if (cookie.status === "duplicate") return { status: "duplicate" } as const;
    if (cookie.status === "valid") {
      const hash = await hashStudentAuthToken(cookie.token);
      if (await this.store.active(hash)) return { status: "active", hash, token: cookie.token } as const;
    }
    return { status: "inactive" } as const;
  }

  fetch(request: Request): Promise<Response> {
    return csrfGet(request, this.applicationOrigin, async () => {
      if (studentCookie(request, "__Host-student_session").status !== "absent") {
        return sessionCsrf(request, this.guard);
      }
      const current = await this.lookup(request);
      if (current.status === "duplicate") return errorResponse("AUTH_FLOW_INVALID");
      if (current.status === "active") {
        return Response.json({ csrfToken: await deriveStudentPreauthCsrfToken(current.token), scope: "preauth" });
      }

      // Complete the crypto before attempting the single write.
      const token = generateStudentAuthToken();
      const hash = await hashStudentAuthToken(token);
      const csrfToken = await deriveStudentPreauthCsrfToken(token);
      const result = await this.store.issue(hash);
      if (result.status !== "committed") return errorResponse("SERVICE_UNAVAILABLE");
      const seconds = result.expiresAt - Math.floor(Date.now() / 1000);
      if (!Number.isSafeInteger(seconds) || seconds <= 0) return errorResponse("SERVICE_UNAVAILABLE");
      return Response.json({ csrfToken, scope: "preauth" }, { headers: {
        "set-cookie": `${name}=${token}; Secure; HttpOnly; SameSite=Lax; Path=/; Max-Age=${Math.min(1800, seconds)}`,
      } });
    });
  }

  // Internal same-request hash only. Future Commands must reassert validity
  // and competing flow state in their own batch.
  async validateAnonymousUnsafe(request: Request) {
    try {
      const origin = canonicalStudentOrigin(this.applicationOrigin);
      if (new URL(request.url).origin !== origin) return { error: "SERVICE_UNAVAILABLE" } as const;
      if (["GET", "HEAD", "OPTIONS"].includes(request.method)) return { error: "INVALID_REQUEST" } as const;
      if (studentCookie(request, "__Host-student_session").status !== "absent" &&
          (await this.guard.resolve(request)).status !== "unauthenticated") {
        return { error: "AUTH_FLOW_INVALID" } as const;
      }
      const current = await this.lookup(request);
      if (current.status !== "active") return { error: "AUTH_FLOW_INVALID" } as const;
      const actual = request.headers.get("x-csrf-token");
      if (!unsafeStudentOrigin(request, origin) || !actual || !isCanonicalToken(actual) ||
          !constantTimeEqual(actual, await deriveStudentPreauthCsrfToken(current.token))) {
        return { error: "CSRF_INVALID" } as const;
      }
      return { preauthHash: current.hash } as const;
    } catch (error) {
      return { error: error instanceof StudentAccessError ? error.code : "SERVICE_UNAVAILABLE" } as const;
    }
  }
}
