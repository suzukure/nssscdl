import { StudentMagicRequest } from "../../src/application/student-magic-request";
import { expect, it, vi } from "vitest";
import { createReadOnlyStudentService } from "../fixtures/read-only-student-service";
import { createReservationStudentService } from "../fixtures/reservation-student-service";
import { StudentAuthCsrfHttpAdapter } from "../../src/http/student-auth-csrf";
import { StudentSessionCsrf } from "../../src/http/student-session-csrf";
import { D1StudentAccessGuard } from "../../src/infrastructure/d1-student-access-guard";
import { source, token } from "./student-session-fixture";

const origin = "https://nssscdl.test";
const url = origin + "/api/auth/student/csrf";
// #1197 independent vectors.
const raw = "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8";
const hash = "ea866a757e4c38babfa8127cbe9a409d3e1f93a00ff1488ff735fcf917afffd0";
const csrf = "kYHlvPVGfm5QJI4sWWtGbdQ1a_t07fE3lkoAWW4ceso";
const sessionCsrf = "xXy84SBT6dcgwq5itllnMjWsCpedRfbpO-t5lrQu9LU";
const name = "__Host-student_preauth";
const pre = name + "=" + raw;
const session = "__Host-student_session=" + token;
const get = (cookie = pre) => new Request(url, { headers: { origin, cookie } });
const post = (cookie = pre, value = csrf) => new Request(origin + "/api/auth/student/magic/request", {
  method: "POST", headers: { origin, cookie, "x-csrf-token": value },
});

function fixture(config = origin) {
  const resolve = vi.fn(async () => ({ status: "forbidden" as const }));
  const active = vi.fn(async (value: string) => value === hash);
  const issue = vi.fn(async () => ({ status: "committed" as const, expiresAt: 2000 }));
  const store = { active, issue };
  return { resolve, active, issue, store, http: new StudentAuthCsrfHttpAdapter({ resolve }, store, config) };
}

function safe(response: Response) {
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect(response.headers.get("referrer-policy")).toBe("no-referrer");
  expect([...response.headers.keys()].filter((key) => key.startsWith("access-control-"))).toEqual([]);
}

it.each(["origin", "metadata"])("reuses active preauth with %s", async (mode) => {
  const f = fixture();
  const request = get();
  if (mode === "metadata") {
    request.headers.delete("origin");
    request.headers.set("sec-fetch-site", "same-origin");
  }
  const response = await f.http.fetch(request);
  safe(response);
  expect(response.status).toBe(200);
  expect(response.headers.has("set-cookie")).toBe(false);
  expect(await response.json()).toEqual({ scope: "preauth", csrfToken: csrf });
  expect(f.active).toHaveBeenCalledExactlyOnceWith(hash);
  expect(f.issue).not.toHaveBeenCalled();
  expect(f.resolve).not.toHaveBeenCalled();
});

it.each([[100, 1800], [1999, 1], [2000, 0], [2001, 0]])(
  "limits Cookie to response-time remainder at %i", async (now, remaining) => {
    const f = fixture();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now * 1000);
    try {
      const response = await f.http.fetch(get(name + "=bad"));
      safe(response);
      expect(f.active).not.toHaveBeenCalled();
      expect(f.issue).toHaveBeenCalledTimes(1);
      expect(response.status).toBe(remaining ? 200 : 503);
      if (remaining) {
        expect(response.headers.get("set-cookie")).toMatch(new RegExp(
          "^" + name + "=[A-Za-z0-9_-]{43}; Secure; HttpOnly; SameSite=Lax; Path=/; Max-Age=" + remaining + "$"));
      } else {
        expect(response.headers.has("set-cookie")).toBe(false);
        expect(await response.json()).toHaveProperty("error.code", "SERVICE_UNAVAILABLE");
      }
    } finally { clock.mockRestore(); }
  },
);

it.each(["duplicate", "null", "missing", "site", "path", "query", "method", "body", "http", "config"])(
  "rejects %s before any DB call", async (mode) => {
    const f = fixture(mode === "config" ? origin + "/" : origin);
    const request = new Request(mode === "http" ? url.replace("https:", "http:") :
      url + (mode === "path" ? "/" : mode === "query" ? "?" : ""), {
      method: mode === "method" ? "POST" : "GET",
      headers: { origin, cookie: mode === "duplicate" ? pre + "; " + pre : pre },
    });
    if (mode === "null") request.headers.set("origin", "null");
    if (mode === "missing") request.headers.delete("origin");
    if (mode === "site") request.headers.set("sec-fetch-site", "same-site");
    if (mode === "body") Object.defineProperty(request, "body", { value: new ReadableStream() });
    const response = await f.http.fetch(request);
    safe(response);
    expect(response.status).toBe(["http", "config"].includes(mode) ? 503 :
      ["null", "missing", "site"].includes(mode) ? 403 : 400);
    expect(response.headers.has("set-cookie")).toBe(false);
    const body = await response.json();
    expect(Object.keys(body)).toEqual(["error"]);
    if (mode === "duplicate") expect(body).toEqual({ error: { code: "AUTH_FLOW_INVALID", retry: "none",
      message: "認証を完了できませんでした。認証操作を最初からやり直してください。" } });
    for (const call of [f.active, f.issue, f.resolve]) expect(call).not.toHaveBeenCalled();
  },
);

it.each(["valid", "bad", "duplicate", "expired", "forbidden", "db"])(
  "Session %s takes precedence even over duplicate preauth", async (mode) => {
    const f = fixture();
    const db = await source();
    if (mode === "expired") db.row.evaluated_at = db.row.expires_at;
    if (mode === "db") db.all.mockRejectedValue(new Error(raw));
    const http = mode === "forbidden" ? f.http :
      new StudentAuthCsrfHttpAdapter(new D1StudentAccessGuard(db.database), f.store, origin);
    const cookie = mode === "bad" ? session + "=" : mode === "duplicate" ? session + "; " + session : session;
    const response = await http.fetch(get(cookie + "; " + pre + "; " + pre));
    safe(response);
    expect(response.status).toBe(mode === "valid" ? 200 : mode === "forbidden" ? 403 : mode === "db" ? 503 : 401);
    if (response.status === 401) expect(response.headers.get("set-cookie")).toMatch(/^__Host-student_session=; .*Max-Age=0;/);
    else expect(response.headers.has("set-cookie")).toBe(false);
    if (mode === "valid") expect(await response.json()).toEqual({
      scope: "session", csrfToken: "p35EDD5VELmGsajOaMrGPH6WzW74IYQLZ9g-3qTG_74",
    });
    else expect(await response.text()).not.toContain(raw);
    expect(f.active).not.toHaveBeenCalled();
    expect(f.issue).not.toHaveBeenCalled();
  },
);

it("validates anonymous unsafe after lookup, with no issuance or cross-scope acceptance", async () => {
  const f = fixture();
  const validate = (request: Request) => f.http.validateAnonymousUnsafe(request);
  expect(await validate(post())).toEqual({ preauthHash: hash });
  for (const cookie of ["", name + "=bad", pre + "; " + pre, session + "; " + pre]) {
    expect(await validate(post(cookie))).toEqual({ error: "AUTH_FLOW_INVALID" });
  }
  expect(f.active).toHaveBeenCalledTimes(1);
  for (const value of [sessionCsrf, csrf + "=", csrf + ", " + csrf, token, ""]) {
    expect(await validate(post(pre, value))).toEqual({ error: "CSRF_INVALID" });
  }
  expect(await new StudentSessionCsrf(origin).validate(post("__Host-student_session=" + raw))).toBe(false);
  for (const mode of ["missing", "null", "cross-site", "suffix", "no-token"]) {
    const request = post();
    if (mode === "missing") request.headers.delete("origin");
    if (mode === "null") request.headers.set("origin", "null");
    if (mode === "cross-site") request.headers.set("sec-fetch-site", "cross-site");
    if (mode === "suffix") request.headers.set("origin", origin + ".evil.test");
    if (mode === "no-token") request.headers.delete("x-csrf-token");
    expect(await validate(request)).toEqual({ error: "CSRF_INVALID" });
  }
  f.active.mockResolvedValue(false);
  expect(await validate(post(pre, "bad"))).toEqual({ error: "AUTH_FLOW_INVALID" });
  f.active.mockRejectedValue(new Error(raw));
  expect(await validate(post())).toEqual({ error: "SERVICE_UNAVAILABLE" });
  expect(f.issue).not.toHaveBeenCalled();
});

it("keeps both #896 compositions Session-only without reading or issuing preauth", async () => {
  const cursorKey = await crypto.subtle.generateKey({ name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const prepare = vi.fn();
  const batch = vi.fn();
  const database = { prepare, withSession: () => ({ prepare, batch }) };
  for (const factory of [createReadOnlyStudentService, createReservationStudentService]) {
    const service = factory({ database, cursorKey, applicationOrigin: origin });
    for (const cookie of ["", pre]) {
      const response = await service.fetch(get(cookie));
      safe(response);
      expect(response.status).toBe(401);
      expect(response.headers.get("set-cookie")).toMatch(/^__Host-student_session=; .*Max-Age=0;/);
      expect(await response.json()).toEqual({ error: {
        code: "UNAUTHENTICATED", message: "認証が必要です。", retry: "none",
      } });
    }
  }
  expect(prepare).not.toHaveBeenCalled();
  expect(batch).not.toHaveBeenCalled();
});

it.each(["hash", "csrf"])("fails replacement %s before issue after an inactive lookup", async (stage) => {
  const f = fixture();
  const original = crypto.subtle.digest.bind(crypto.subtle);
  const digest = vi.spyOn(crypto.subtle, "digest");
  f.active.mockImplementationOnce(async () => {
    if (stage === "csrf") digest.mockImplementationOnce(original);
    digest.mockRejectedValueOnce(new Error(raw));
    return false;
  });
  try {
    const response = await f.http.fetch(get());
    safe(response);
    expect(response.status).toBe(503);
    expect(response.headers.has("set-cookie")).toBe(false);
    expect(await response.json()).toEqual({ error: {
      code: "SERVICE_UNAVAILABLE", retry: "later", message: "現在サービスを利用できません。時間をおいて再度お試しください。",
    } });
    expect(f.active).toHaveBeenCalledExactlyOnceWith(hash);
    expect(digest).toHaveBeenCalledTimes(stage === "csrf" ? 3 : 2);
    expect(f.issue).not.toHaveBeenCalled();
  } finally { digest.mockRestore(); }
});

it("passes only this request's verified preauth hash to the private Magic command", async () => {
  const f = fixture();
  const execute = vi.fn(async () => ({ status: "suppressed" as const }));
  const app = new StudentMagicRequest({ reserveMagicSource: async () => ({ status: "committed" }) },
    { verify: async () => "verified" }, { execute });
  for (const request of [post(pre, sessionCsrf), post()]) {
    const context = await f.http.validateAnonymousUnsafe(request);
    if ("error" in context) {
      expect(context.error).toBe("CSRF_INVALID");
      expect(execute).not.toHaveBeenCalled();
      continue;
    }
    const body = { email: "student@example.org", turnstileToken: "stub", preauthHash: "client" };
    await app.request({ ...context, platformIp: "192.0.2.1" }, body);
  }
  expect(execute).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ preauthHash: hash }));
});
