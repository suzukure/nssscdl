// Shared #842 / #865 HTTP-infrastructure parser; raw token stays transient.
import { isCanonicalToken } from "../application/student-auth-primitives";
export { isCanonicalToken };

export function studentCookie(request: Request, name: "__Host-student_session" | "__Host-student_preauth") {
  const matches = (request.headers.get("cookie") ?? "").split(";")
    .map((part) => part.trim())
    .filter((part) => part.split("=", 1)[0] === name);
  if (matches.length === 0) return { status: "absent" } as const;
  if (matches.length !== 1) return { status: "duplicate" } as const;
  const token = matches[0].slice(name.length + 1);
  return matches[0] === `${name}=${token}` && isCanonicalToken(token)
    ? { status: "valid", token } as const : { status: "invalid" } as const;
}

export function studentSessionToken(request: Request): string | null {
  const cookie = studentCookie(request, "__Host-student_session");
  return cookie.status === "valid" ? cookie.token : null;
}
