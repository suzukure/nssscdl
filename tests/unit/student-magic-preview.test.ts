import { afterEach, expect, it, vi } from "vitest";
import { StudentMagicPreview, type MagicPreviewQuery } from "../../src/application/student-magic-preview";
import { D1StudentMagicPreviewStore } from "../../src/infrastructure/d1-student-magic-preview";
import { hashToken } from "../integration/student-session-fixture";

const token = "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8";
const context = { preauthHash: "a".repeat(64) };
const email = "User+tag@Example.ORG";
const unavailable = { code: "SERVICE_UNAVAILABLE" };
const invalid = { code: "AUTH_FLOW_INVALID" };

afterEach(() => { vi.restoreAllMocks(); });

it("sends only the current Browser hash and canonical bearer hash to the read Port", async () => {
  const read = vi.fn<(query: MagicPreviewQuery) => Promise<{ email: string }>>(async () => ({ email }));
  const input = { ...context, actor: "forged", purpose: "forged", oldSession: "forged" };
  const result = new StudentMagicPreview({ read }).preview(input, token);
  input.preauthHash = "b".repeat(64);
  expect(await result).toEqual({ email });
  expect(read.mock.calls).toEqual([[{ ...context, challengeHash: await hashToken(token) }]]);
});

it.each(["", token + "=", token.slice(0, -1) + "9", " " + token])(
  "rejects noncanonical tokens before reading (%s)", async value => {
    const read = vi.fn();
    expect(await new StudentMagicPreview({ read }).preview(context, value)).toEqual(invalid);
    expect(read).not.toHaveBeenCalled();
  });

it("does not read with invalid Server context or digest failure", async () => {
  const read = vi.fn();
  const app = new StudentMagicPreview({ read });
  expect(await app.preview({ preauthHash: token }, token)).toEqual(unavailable);
  vi.spyOn(crypto.subtle, "digest").mockRejectedValue(new Error("private"));
  expect(await app.preview(context, token)).toEqual(unavailable);
  expect(read).not.toHaveBeenCalled();
});

it.each([{ email, purpose: "private" }, { email: " " + email }, { email, code: "AUTH_FLOW_INVALID" }])(
  "withholds malformed Port success (%j)", async result => {
    const read = vi.fn(async () => result);
    expect(await new StudentMagicPreview({ read }).preview(context, token)).toEqual(unavailable);
    expect(read).toHaveBeenCalledTimes(1);
  });

it.each(["valid", "throw", "failed", "missing", "duplicate", "wrong hash", "missing clock"])(
  "reads once on a first-primary session and handles %s response", async kind => {
    const challengeHash = await hashToken(token);
    const row = {
      preauth_hash: context.preauthHash, preauth_created_at: 1, preauth_expires_at: 1801,
      evaluated_at: kind === "missing clock" ? undefined : 100,
      challenge_hash: kind === "wrong hash" ? "b".repeat(64) : challengeHash,
      purpose: "student_magic_login", email, email_key: "User+tag@example.org",
      created_at: 100, expires_at: 1000, consumed_at: null, superseded_at: null,
    };
    const all = vi.fn(async () => {
      if (kind === "throw") throw new Error("private");
      return { success: kind !== "failed", results: kind === "missing" ? [] : kind === "duplicate" ? [row, row] : [row] };
    });
    const bind = vi.fn<(...values: unknown[]) => void>();
    const statement = { all, bind(...values: unknown[]) { bind(...values); return statement; } };
    const prepare = vi.fn(() => statement);
    const withSession = vi.fn(() => ({ prepare }));
    const app = new StudentMagicPreview(new D1StudentMagicPreviewStore({ withSession }));
    expect(await app.preview(context, token)).toEqual(kind === "valid" ? { email } : unavailable);
    expect(withSession.mock.calls).toEqual([["first-primary"]]);
    expect(prepare).toHaveBeenCalledTimes(1);
    expect(bind.mock.calls).toEqual([[context.preauthHash, challengeHash]]);
    expect(all).toHaveBeenCalledTimes(1);
  });
