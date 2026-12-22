import { hashStudentAuthToken, normalizeStudentEmail } from "../application/student-auth-primitives";
import type { Claim, StudentOidc } from "../application/student-google-provider";

interface Settings {
  issuer: string;
  authorizationEndpoint: string;
  authorizationOrigin: string;
  tokenEndpoint: string;
  keysEndpoint: string;
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  timeoutMs: number;
}
const invalid = { code: "AUTH_FLOW_INVALID" } as const;
const unavailable = { code: "AUTH_PROVIDER_UNAVAILABLE" } as const;
const nonempty = (s: unknown): s is string => typeof s === "string" && !!s.trim();

function decode(part: string) {
  if (!/^[A-Za-z0-9_-]+$/.test(part)) throw new Error();
  const raw = atob(part.replaceAll("-", "+").replaceAll("_", "/"));
  if (btoa(raw).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "") !== part) throw new Error();
  return Uint8Array.from(raw, c => c.charCodeAt(0));
}
function parse(part: string): Record<string, unknown> {
  const value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(decode(part)));
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error();
  return value;
}

async function validate(payload: string, config: Settings, claim: Claim) {
  const { iss, sub, aud, azp, nonce, email, email_verified, hd, iat, exp, nbf } = parse(payload);
  const ids = Array.isArray(aud) ? aud : [aud];
  const now = Math.floor(Date.now() / 1000);
  if (iss !== config.issuer || !nonempty(sub) || !ids.every(nonempty) || !ids.includes(config.clientId) ||
      ((ids.length > 1 || azp !== undefined) && azp !== config.clientId) ||
      typeof iat !== "number" || !Number.isSafeInteger(iat) || iat > now ||
      typeof exp !== "number" || !Number.isSafeInteger(exp) || now >= exp ||
      (nbf !== undefined && (typeof nbf !== "number" || !Number.isSafeInteger(nbf) || nbf > now)) ||
      typeof nonce !== "string" || await hashStudentAuthToken(nonce) !== claim.nonceHash ||
      email_verified !== true || typeof email !== "string") return invalid;
  const verifiedEmail = normalizeStudentEmail(email);
  if (!verifiedEmail) return invalid;
  if (!verifiedEmail.emailKey.endsWith("@gmail.com") &&
      !(nonempty(hd) && hd === hd.trim() && normalizeStudentEmail("x@" + hd))) return invalid;
  return { identity: { issuer: iss, subject: sub, verifiedEmail } };
}

export class GoogleOidc implements StudentOidc {
  private readonly config: Settings;
  get redirectUri() { return this.config.redirectUri; }

  constructor(settings: Settings, private readonly request: typeof fetch) {
    const c = this.config = { ...settings };
    try {
      for (const value of [c.authorizationEndpoint, c.tokenEndpoint, c.keysEndpoint, c.issuer, c.redirectUri]) {
        const url = new URL(value);
        if (url.protocol !== "https:" || url.username || url.password || /[?#]/.test(value) ||
            (value !== url.href && value !== url.origin)) throw new Error();
      }
      if (new URL(c.authorizationEndpoint).origin !== c.authorizationOrigin ||
          c.redirectUri !== new URL(c.redirectUri).origin + "/api/auth/student/google/callback" ||
          !nonempty(c.clientId) || !nonempty(c.clientSecret) ||
          !Number.isSafeInteger(c.timeoutMs) || c.timeoutMs <= 0 || c.timeoutMs > 2147483647) throw new Error();
    } catch {
      throw new Error("Invalid Google settings");
    }
  }

  authorization({ state, nonce, challenge }: Parameters<StudentOidc["authorization"]>[0]) {
    const c = this.config;
    const url = new URL(c.authorizationEndpoint);
    url.search = new URLSearchParams({ response_type: "code", client_id: c.clientId, redirect_uri: c.redirectUri,
      scope: "openid email", state, nonce, code_challenge: challenge, code_challenge_method: "S256" }).toString();
    return url.href;
  }

  async exchange(claim: Claim, code: string) {
    const c = this.config;
    if (claim.redirectUri !== c.redirectUri) return invalid;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), c.timeoutMs);
    const options = { redirect: "error", signal: controller.signal } as const;
    try {
      const response = await this.request(c.tokenEndpoint, { ...options, method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ grant_type: "authorization_code", code, client_id: c.clientId,
          redirect_uri: c.redirectUri, code_verifier: claim.verifier, client_secret: c.clientSecret }).toString() });
      const body = await response.json();
      if (controller.signal.aborted || response.redirected) return unavailable;
      if (response.status === 400 && body?.error === "invalid_grant" && !("id_token" in body)) return invalid;
      if (response.status !== 200 || !nonempty(body?.id_token) || "error" in body) return unavailable;
      const parts = body.id_token.split(".");
      if (parts.length !== 3) return invalid;
      const [header, payload, signature] = parts;
      let kid;
      try {
        const h = parse(header);
        if (h.alg !== "RS256" || !nonempty(h.kid) || "crit" in h || "b64" in h) return invalid;
        kid = h.kid;
      } catch {
        return invalid;
      }
      const keys = await this.request(c.keysEndpoint, options);
      if (keys.redirected || keys.status !== 200) return unavailable;
      const jwks = await keys.json();
      if (controller.signal.aborted || !Array.isArray(jwks?.keys) || !jwks.keys.length) return unavailable;
      const matches = jwks.keys.filter((k: { kid: string }) => k.kid === kid);
      if (!matches.length) return invalid;
      if (matches.length !== 1) return unavailable;
      const key = matches[0];
      if (key.kty !== "RSA" || (key.use !== undefined && key.use !== "sig") ||
          (key.alg !== undefined && key.alg !== "RS256")) return invalid;
      const algorithm = { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" };
      const publicKey = await crypto.subtle.importKey("jwk", key, algorithm, false, ["verify"]);
      try {
        if (!await crypto.subtle.verify(algorithm, publicKey, decode(signature),
          new TextEncoder().encode(header + "." + payload))) return invalid;
        return await validate(payload, c, claim);
      } catch {
        return invalid;
      }
    } catch {
      return unavailable;
    } finally {
      clearTimeout(timer);
    }
  }
}
