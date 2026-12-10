// Student authentication only. Raw tokens and addresses stay transient.
const tokenBytes = 32;
const canonicalToken = /^[A-Za-z0-9_-]{43}$/;
const asciiDotAtom = /^[A-Za-z0-9!#$%&'*+\/=?^_`{|}~-]+(?:\.[A-Za-z0-9!#$%&'*+\/=?^_`{|}~-]+)*$/;
const asciiDomainName = /^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/;

function base64url(binary: string): string {
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function isCanonicalToken(value: string): boolean {
  if (value.length !== 43 || !canonicalToken.test(value)) return false;
  try {
    const binary = atob(value.replace(/-/g, "+").replace(/_/g, "/") + "=");
    return binary.length === tokenBytes && base64url(binary) === value;
  } catch {
    throw new Error("STUDENT_AUTH_CRYPTO_UNAVAILABLE");
  }
}

export function generateStudentAuthToken(): string {
  try {
    const bytes = crypto.getRandomValues(new Uint8Array(tokenBytes));
    return base64url(String.fromCharCode(...bytes));
  } catch {
    throw new Error("STUDENT_AUTH_CRYPTO_UNAVAILABLE");
  }
}

async function sha256(value: string): Promise<Uint8Array> {
  try {
    return new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)));
  } catch {
    throw new Error("STUDENT_AUTH_CRYPTO_UNAVAILABLE");
  }
}

async function sha256Hex(value: string): Promise<string> {
  const bytes = await sha256(value);
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function requireCanonicalToken(value: string): void {
  if (!isCanonicalToken(value)) throw new Error("INVALID_STUDENT_AUTH_TOKEN");
}

export async function hashStudentAuthToken(token: string): Promise<string> {
  requireCanonicalToken(token);
  return sha256Hex(token);
}

async function deriveToken(token: string, prefix: "" | "student-csrf-v1:" | "student-preauth-csrf-v1:"): Promise<string> {
  requireCanonicalToken(token);
  const digest = await sha256(prefix + token);
  try {
    return base64url(String.fromCharCode(...digest));
  } catch {
    throw new Error("STUDENT_AUTH_CRYPTO_UNAVAILABLE");
  }
}

export function createStudentPkceChallenge(verifier: string): Promise<string> {
  return deriveToken(verifier, "");
}

export function deriveStudentSessionCsrfToken(rawSessionToken: string): Promise<string> {
  return deriveToken(rawSessionToken, "student-csrf-v1:");
}

export function deriveStudentPreauthCsrfToken(rawPreauthToken: string): Promise<string> {
  return deriveToken(rawPreauthToken, "student-preauth-csrf-v1:");
}

export interface NormalizedStudentEmail {
  readonly email: string;
  readonly emailKey: string;
}

export function normalizeStudentEmail(input: string): NormalizedStudentEmail | null {
  // Check controls before trim so an edge tab or newline cannot be accepted.
  if (/\p{Cc}/u.test(input)) return null;
  const email = input.trim();
  if (/\s/u.test(email)) return null;

  const at = email.indexOf("@");
  if (at === -1 || at !== email.lastIndexOf("@")) return null;
  const local = email.slice(0, at);
  const domain = email.slice(at + 1);
  if (!asciiDotAtom.test(local) || !domain || /[\\/:?#%\[\]]/.test(domain)) return null;

  try {
    const hostname = new URL("https://" + domain).hostname.toLowerCase();
    if (!asciiDomainName.test(hostname)) return null;
    // URL serializes canonical and noncanonical IPv4 inputs as dotted decimal.
    if (/^\d+\.\d+\.\d+\.\d+$/.test(hostname)) return null;
    return { email, emailKey: local + "@" + hostname };
  } catch {
    return null;
  }
}

export async function hashStudentMagicDestinationKey(input: string): Promise<string> {
  const address = normalizeStudentEmail(input);
  if (address === null) throw new Error("INVALID_STUDENT_EMAIL");
  return sha256Hex("student-magic-destination-v1:" + address.emailKey);
}

/** The caller provides the trusted platform's canonical IP text. */
export function hashStudentAuthSourceKey(platformIp: string): Promise<string> {
  return sha256Hex("student-auth-source-v1:" + platformIp);
}
