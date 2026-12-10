import { describe, expect, it, vi } from "vitest";
import {
  createStudentPkceChallenge,
  deriveStudentPreauthCsrfToken,
  deriveStudentSessionCsrfToken,
  generateStudentAuthToken,
  hashStudentAuthSourceKey,
  hashStudentAuthToken,
  hashStudentMagicDestinationKey,
  isCanonicalToken,
  normalizeStudentEmail,
} from "../../src/application/student-auth-primitives";

// Fixed vectors computed independently with Python hashlib and base64.
const raw = "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8";
const email = "  User.Name+Tag@BÜCHER.Example  ";
const equivalent = "User.Name+Tag@xn--bcher-kva.example";

describe("Student authentication tokens", () => {
  it("requests 32 random bytes separately for each token", () => {
    let calls = 0;
    const random = vi.spyOn(crypto, "getRandomValues").mockImplementation((buffer) => {
      expect(buffer).toBeInstanceOf(Uint8Array);
      expect(buffer?.byteLength).toBe(32);
      (buffer as Uint8Array).set(Uint8Array.from({ length: 32 }, (_, index) => index + calls));
      calls++;
      return buffer;
    });
    try {
      expect(generateStudentAuthToken()).toBe(raw);
      expect(generateStudentAuthToken()).toBe("AQIDBAUGBwgJCgsMDQ4PEBESExQVFhcYGRobHB0eHyA");
      expect(random).toHaveBeenCalledTimes(2);
      expect(random.mock.calls[0][0]).not.toBe(random.mock.calls[1][0]);
    } finally {
      random.mockRestore();
    }
  });

  it("matches the fixed SHA-256, S256 and separate CSRF vectors", async () => {
    expect(isCanonicalToken(raw)).toBe(true);
    expect(await hashStudentAuthToken(raw)).toBe("ea866a757e4c38babfa8127cbe9a409d3e1f93a00ff1488ff735fcf917afffd0");
    expect(await createStudentPkceChallenge(raw)).toBe("6oZqdX5MOLq_qBJ8vppAnT4fk6AP8UiP9zX8-Rev_9A");
    expect(await deriveStudentSessionCsrfToken(raw)).toBe("xXy84SBT6dcgwq5itllnMjWsCpedRfbpO-t5lrQu9LU");
    expect(await deriveStudentPreauthCsrfToken(raw)).toBe("kYHlvPVGfm5QJI4sWWtGbdQ1a_t07fE3lkoAWW4ceso");
  });

  it.each([raw.slice(0, -1) + "9", raw + "=", raw.slice(1), raw + "A", "/" + raw.slice(1), raw + "\n", ""])(
    "rejects malformed and noncanonical token %j before hashing",
    async (value) => {
      const digest = vi.spyOn(crypto.subtle, "digest");
      try {
        expect(isCanonicalToken(value)).toBe(false);
        await expect(hashStudentAuthToken(value)).rejects.toThrow(/^INVALID_STUDENT_AUTH_TOKEN$/);
        await expect(createStudentPkceChallenge(value)).rejects.toThrow(/^INVALID_STUDENT_AUTH_TOKEN$/);
        await expect(deriveStudentSessionCsrfToken(value)).rejects.toThrow(/^INVALID_STUDENT_AUTH_TOKEN$/);
        await expect(deriveStudentPreauthCsrfToken(value)).rejects.toThrow(/^INVALID_STUDENT_AUTH_TOKEN$/);
        expect(digest).not.toHaveBeenCalled();
      } finally {
        digest.mockRestore();
      }
    },
  );

  it("hides the underlying randomness and digest errors", async () => {
    const random = vi.spyOn(crypto, "getRandomValues").mockImplementation(() => {
      throw new Error("synthetic private detail");
    });
    const digest = vi.spyOn(crypto.subtle, "digest").mockRejectedValue(new Error("synthetic private detail"));
    try {
      expect(() => generateStudentAuthToken()).toThrow(/^STUDENT_AUTH_CRYPTO_UNAVAILABLE$/);
      const results = await Promise.allSettled([
        hashStudentAuthToken(raw), createStudentPkceChallenge(raw), deriveStudentSessionCsrfToken(raw),
        deriveStudentPreauthCsrfToken(raw), hashStudentMagicDestinationKey(email), hashStudentAuthSourceKey("2001:db8::1"),
      ]);
      for (const result of results) {
        expect(result).toEqual({ status: "rejected", reason: new Error("STUDENT_AUTH_CRYPTO_UNAVAILABLE") });
        if (result.status === "rejected") expect(result.reason.cause).toBeUndefined();
      }
    } finally {
      random.mockRestore();
      digest.mockRestore();
    }
  });
});

describe("Student email and rate-limit keys", () => {
  it("keeps the trimmed original and preserves all ASCII atext in the key", () => {
    const local = "Az09!#$%&'*+-/=?^`_{|}~.Next";
    expect(normalizeStudentEmail(local + "@Example.ORG")).toEqual({
      email: local + "@Example.ORG",
      emailKey: local + "@example.org",
    });
    expect(normalizeStudentEmail(email)).toEqual({ email: "User.Name+Tag@BÜCHER.Example", emailKey: equivalent });
    expect(normalizeStudentEmail(equivalent)?.emailKey).toBe(equivalent);
  });

  it.each([
    "user.Name+Tag@xn--bcher-kva.example",
    "UserName+Tag@xn--bcher-kva.example",
    "User.Name@xn--bcher-kva.example",
    "User.Name+Tag@example.org",
  ])("preserves the distinct key %s", (value) => {
    expect(normalizeStudentEmail(value)?.emailKey).toBe(value);
    expect(value).not.toBe(equivalent);
  });

  it.each([
    "", "@example.org", "user@", "user.example.org", '"user"@example.org', '"u@ser"@example.org',
    "利用者@example.org", ".user@example.org", "user.@example.org", "u..ser@example.org",
    "Name <user@example.org>", "user@example.org,other@example.org", "u ser@example.org",
    "user@exam ple.org", "\tuser@example.org", "user@example.org\n", "u\u0000ser@example.org",
    "user@example.org\u0085",
    "user@name@example.org", "user@example.org:443", "user@https://example.org",
    "user@example.org/path", "user@example.org\\path", "user@example.org?", "user@example.org#",
    "user@%65xample.org", "user@example..org",
  ])("rejects invalid addr-spec %j", (value) => {
    expect(normalizeStudentEmail(value)).toBeNull();
  });

  it.each([
    "user@example.org.",
    "user@example.org\u3002",
    "user@example.org\uFF0E",
    "user@example.org\uFF61",
    "user@192.0.2.1",
    "user@0xc0000201",
    "user@[192.0.2.1]",
    "user@[IPv6:2001:db8::1]",
  ])("rejects invalid domain in %j for normalization and destination key derivation", async (value) => {
    expect(normalizeStudentEmail(value)).toBeNull();
    await expect(hashStudentMagicDestinationKey(value)).rejects.toThrow(/^INVALID_STUDENT_EMAIL$/);
  });

  it("matches the fixed destination and trusted source vectors", async () => {
    const destinationHash = "bcce61a1c788b7f9b19fc813c546322dad574a3ff05b94bbf87fa8ff6530e65a";
    expect(await hashStudentMagicDestinationKey(email)).toBe(destinationHash);
    expect(await hashStudentMagicDestinationKey(equivalent)).toBe(destinationHash);
    expect(await hashStudentMagicDestinationKey("user.Name+Tag@bücher.example")).not.toBe(destinationHash);
    expect(await hashStudentAuthSourceKey("2001:db8::1")).toBe("c7a36027e1603e12dbb9c66b3b811a5df944d95b1401dd5fcd4834d1e5ab3d1b");
    await expect(hashStudentMagicDestinationKey("user@example.org/secret")).rejects.toThrow(/^INVALID_STUDENT_EMAIL$/);
  });
});
