// Shared #842 / #865 HTTP-infrastructure parser; raw token stays transient.
import { isCanonicalToken } from "../application/student-auth-primitives";
export { isCanonicalToken };

export function studentSessionToken(request: Request): string | null {
  const matches = (request.headers.get("cookie") ?? "").split(";")
    .map((part) => part.trim())
    .filter((part) => part.split("=", 1)[0] === "__Host-student_session");
  if (matches.length !== 1) return null;
  const token = matches[0].slice("__Host-student_session=".length);
  return matches[0] === `__Host-student_session=${token}` && isCanonicalToken(token) ? token : null;
}
