const base64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replaceAll("+", "-")
  .replaceAll("/", "_").replace(/=+$/, "");
const encode = (o: unknown) => base64(new TextEncoder().encode(JSON.stringify(o)));
export const settings = {
  issuer: "https://issuer.invalid", clientId: "client", clientSecret: "private", timeoutMs: 5000,
  authorizationEndpoint: "https://issuer.invalid/auth", authorizationOrigin: "https://issuer.invalid",
  tokenEndpoint: "https://issuer.invalid/token", keysEndpoint: "https://keys.invalid/keys",
  redirectUri: "https://school.invalid/api/auth/student/google/callback",
};
const algorithm = { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" };
export async function signer() {
  const pair = await crypto.subtle.generateKey({ ...algorithm, modulusLength: 2048,
    publicExponent: new Uint8Array([1, 0, 1]) }, true, ["sign", "verify"]);
  const key = await crypto.subtle.exportKey("jwk", pair.publicKey);
  return { key, async sign(header: object, payload: object, corrupt = false) {
    const input = encode(header) + "." + encode(payload);
    const signature = await crypto.subtle.sign(algorithm, pair.privateKey, new TextEncoder().encode(input));
    return input + "." + (corrupt ? "AAAA" : base64(new Uint8Array(signature)));
  } };
}
