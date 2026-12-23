import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { StudentMagicRequest } from "../../src/application/student-magic-request";
import { D1StudentSourceRate } from "../../src/infrastructure/d1-student-auth-rate";
import { D1StudentMagicStore } from "../../src/infrastructure/d1-student-magic-request";
import { hashToken, token as state } from "../integration/student-session-fixture";
const db = env.AUTH_DB;
const sql = (q: string) => db.prepare(q);
const T = 400000;
const clock = "CAST(strftime('%s','now') AS INTEGER)";
const sender = { preauthHash: "a".repeat(64), platformIp: "2001:db8::1" };
const old = { id: "old", tokenHash: "c".repeat(64) };
const browser = { preauthHash: "b".repeat(64), oldSession: old };
const email = "User+tag@example.org";
const redirectUri = "https://example.org/api/auth/student/google/callback";
const unknown = { status: "unknown", code: "SERVICE_UNAVAILABLE" };
const invalid = { status: "not-started", code: "AUTH_FLOW_INVALID" };
const rows = async (table: string) => (await sql(`SELECT * FROM ${table} ORDER BY rowid`).all()).results;
const tables = ["student_registration_proofs", "student_google_flows", "student_magic_challenges",
  "student_invitations", "student_auth_preauth", "student_sessions", "student_contacts", "student_accounts",
  "student_security_access", "student_reservations", "lesson_slots", "schedule_months", "students",
  "student_registration_settings", "student_auth_rate_events", "command_guards"];
async function snapshot() {
  return Object.fromEntries(await Promise.all(tables.map(async table => [table, await rows(table)] as const)));
}
function fixed(t = T) {
  return { withSession(constraint: "first-primary") {
    const session = db.withSession(constraint);
    return { prepare: (q: string) => session.prepare(q.replaceAll(clock, String(t))), batch: session.batch.bind(session) };
  } };
}
export async function migrate() {
  await applyD1Migrations(db, [...env.RESERVATION_MIGRATIONS, ...env.PROVIDER_MIGRATIONS, ...env.AUTH_FLOW_MIGRATIONS]);
}
export async function seed() {
  await db.batch(tables.map(table => sql("DELETE FROM " + table)));
  await db.batch([
    sql("INSERT INTO students VALUES ('s','active',NULL),('other','active',NULL)"),
    sql("INSERT INTO student_security_access VALUES ('s','active',1),('other','active',1)"),
    sql("INSERT INTO student_accounts VALUES ('account','s','student'),('another','other','student')"),
    sql("INSERT INTO student_contacts VALUES ('s','Student',?,?,1)").bind(email, email),
    sql("INSERT INTO student_registration_settings VALUES (1,'invitation_only')"),
    sql("INSERT INTO schedule_months VALUES ('m','2026-12',1,1,1)"),
    sql("INSERT INTO lesson_slots VALUES ('slot','m','2026-12-01','10:00','11:00',100,3700,'enabled')"),
    sql("INSERT INTO student_reservations VALUES ('r','s','slot','confirmed','standard','standard',1,NULL,1)"),
    sql(`INSERT INTO student_sessions VALUES ('old','account','student',?,1,100,NULL),
      ('keep','account','student',?,1,2000000,NULL),('another','another','student',?,1,2000000,NULL)`)
      .bind(old.tokenHash, "d".repeat(64), "e".repeat(64)),
    sql("INSERT INTO student_invitations VALUES (?,'inv','student_invitation',?,?,?,NULL,NULL)")
      .bind("f".repeat(64), email, T, T + 259200),
    ...[sender, browser].flatMap(({ preauthHash }, i) => {
      const source = String(i).repeat(64);
      const address = i + "@example.org";
      return [
        sql("INSERT INTO student_auth_preauth VALUES (?,?,?)").bind(preauthHash, T - 10, T + 1790),
        sql(`INSERT INTO student_magic_challenges VALUES
          (?,'student_magic_register',NULL,?,?,NULL,?,?,?,NULL)`).bind(source, address, address, T - 5, T + 895, T - 1),
        sql(`INSERT INTO student_registration_proofs VALUES
          (?,?,'student_magic_register',NULL,NULL,?,?,NULL,?,?)`).bind(preauthHash, source, address, address, T - 1, T + 895),
        sql(`INSERT INTO student_google_flows VALUES (?,?,'student_google_login',?,?,?,?,NULL,?,?,NULL,NULL,NULL)`)
          .bind("flow" + i, preauthHash, String(i + 2).repeat(64), String(i + 4).repeat(64), state, redirectUri, T, T + 600),
      ];
    }),
    sql(`INSERT INTO student_google_flows VALUES ('claimed',?,'student_google_login',?,?,NULL,?,NULL,?,?,?,NULL,NULL)`)
      .bind(browser.preauthHash, "6".repeat(64), "7".repeat(64), redirectUri, T - 2, T + 598, T - 1),
    sql("UPDATE student_google_flows SET state_hash=? WHERE id='flow1'").bind(await hashToken(state)),
  ]);
}
export async function issue(address = email, invitationToken?: string, t = T) {
  const source = fixed(t);
  const result = await new StudentMagicRequest(new D1StudentSourceRate(source), { verify: async () => "verified" },
    new D1StudentMagicStore(source)).request(sender, { email: address, invitationToken, turnstileToken: "stub" });
  if (result.status !== "committed") throw new Error("Challenge missing");
  return result.token;
}

export { db, sql, T, clock, sender, browser, redirectUri, unknown, invalid, rows, snapshot, fixed };
