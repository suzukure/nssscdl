import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, expect, it } from "vitest";

const db = env.AUTH_DB;
const sql = (query: string) => db.prepare(query);
const newTables = ["student_auth_preauth", "student_invitations"];
const invitationIndex = "ux_student_invitation_pending";
const schema = async () => (await sql(`SELECT type, name, tbl_name, sql FROM sqlite_master
  WHERE name NOT LIKE 'sqlite_%' AND name NOT IN ('d1_migrations','_cf_METADATA') ORDER BY name`)
  .all<{ type: string; name: string; tbl_name: string }>()).results;
const rows = async (table: string) => (await sql(`SELECT * FROM "${table}" ORDER BY rowid`).all()).results;

async function integrity() {
  expect(env.RESERVATION_INTEGRITY_SCANS).toHaveLength(12);
  for (const query of ["PRAGMA foreign_key_check", env.AUTH_INTEGRITY_SQL, ...env.RESERVATION_INTEGRITY_SCANS]) {
    expect((await sql(query).all()).results).toEqual([]);
  }
}

beforeAll(async () => {
  const oldMigrations = [...env.AUTH_MIGRATIONS, ...env.RESERVATION_MIGRATIONS, ...env.PROVIDER_MIGRATIONS];
  const versions = oldMigrations.map((migration: { name: string }) => migration.name.slice(0, 4));
  expect(versions).toEqual(Array.from({ length: 13 }, (_, i) => String(i + 1).padStart(4, "0")));
  const newMigrations = env.AUTH_FLOW_MIGRATIONS.filter((migration: { name: string }) => migration.name.startsWith("0014_"));
  expect(newMigrations.map((migration: { name: string }) => migration.name))
    .toEqual(["0014_student_preauth_invitation.sql"]);

  await applyD1Migrations(db, [...env.RESERVATION_MIGRATIONS, ...env.PROVIDER_MIGRATIONS]);
  const start = Date.parse("2099-11-15T10:00:00+09:00") / 1000;
  await db.batch([
    sql("INSERT INTO students VALUES ('student','active',NULL)"),
    sql("INSERT INTO student_security_access VALUES ('student','active',0)"),
    sql("INSERT INTO student_accounts VALUES ('account','student','student')"),
    sql(`WITH clock AS (SELECT CAST(strftime('%s','now') AS INTEGER) AS t)
      INSERT INTO student_sessions SELECT 'session','account','student',?,t,t+86400,NULL FROM clock`).bind("a".repeat(64)),
    sql("INSERT INTO schedule_months VALUES ('month','2099-11',0,0,0)"),
    sql("INSERT INTO lesson_slots VALUES ('slot','month','2099-11-15','10:00','11:00',?,?,'enabled')").bind(start, start + 3600),
    sql("INSERT INTO student_reservations VALUES ('reservation','student','slot','student_cancelled','standard',NULL,0,1,1)"),
    sql("INSERT INTO student_contacts VALUES ('student','Fixture','fixture@example.test','fixture@example.test',1)"),
    sql("INSERT INTO student_google_bindings VALUES ('account','https://issuer.example.test','subject')"),
    sql("INSERT INTO student_registration_settings VALUES (1,'invitation_only')"),
  ]);
  await integrity();
  const oldObjects = await schema();
  expect(oldObjects.map(({ name }) => name)).toEqual(expect.arrayContaining([
    "student_contacts", "student_google_bindings", "student_registration_settings", "ix_google_bindings_account",
  ]));
  const oldTables = oldObjects.filter(({ type }) => type === "table").map(({ name }) => name);
  expect(oldTables).toHaveLength(21);
  const oldRows = await Promise.all(oldTables.map(rows));
  const view = () => sql("SELECT * FROM student_session_access_v1 ORDER BY session_id").all();
  const oldView = (await view()).results;
  expect(oldView).toEqual([expect.objectContaining({
    session_id: "session", student_id: "student", role_scope: "student",
    lifecycle: "active", access_state: "active", revoked_at: null,
  })]);
  const ledger = () => sql("SELECT * FROM d1_migrations ORDER BY id").all<{ name: string }>();
  const oldLedger = (await ledger()).results;
  expect(oldLedger.map(({ name }) => name)).toEqual(oldMigrations.map((migration: { name: string }) => migration.name));

  await applyD1Migrations(db, newMigrations);

  const objects = await schema();
  const added = objects.filter(({ tbl_name }) => newTables.includes(tbl_name));
  expect(added.map(({ type, name }) => [type, name])).toEqual([
    ["table", newTables[0]], ["table", newTables[1]], ["index", invitationIndex],
  ]);
  expect(objects.filter(({ tbl_name }) => !newTables.includes(tbl_name))).toEqual(oldObjects);
  expect(await Promise.all(oldTables.map(rows))).toEqual(oldRows);
  expect((await view()).results).toEqual(oldView);
  const upgradedLedger = (await ledger()).results;
  expect(upgradedLedger.slice(0, -1)).toEqual(oldLedger);
  expect(upgradedLedger.at(-1)?.name).toBe("0014_student_preauth_invitation.sql");
  expect(await Promise.all(newTables.map(rows))).toEqual([[], []]);
  await integrity();
});

it("[#1191 DDL] exact column types, nullability, primary keys and partial UNIQUE index", async () => {
  const columns = async (table: string) => (await sql(`PRAGMA table_info('${table}')`)
    .all<{ name: string; type: string; notnull: number; pk: number; dflt_value: string | null }>()).results
    .map((row) => [row.name, row.type, row.notnull, row.pk, row.dflt_value]);
  expect(await columns("student_auth_preauth")).toEqual([
    ["token_hash", "TEXT", 1, 1, null], ["created_at", "INTEGER", 1, 0, null], ["expires_at", "INTEGER", 1, 0, null],
  ]);
  expect(await columns("student_invitations")).toEqual([
    ["token_hash", "TEXT", 1, 1, null], ["invitation_id", "TEXT", 1, 0, null],
    ["purpose", "TEXT", 1, 0, null], ["recipient_email", "TEXT", 1, 0, null],
    ["created_at", "INTEGER", 1, 0, null], ["expires_at", "INTEGER", 1, 0, null],
    ["consumed_at", "INTEGER", 0, 0, null], ["superseded_at", "INTEGER", 0, 0, null],
  ]);
  expect((await sql("PRAGMA index_list('student_invitations')").all()).results)
    .toContainEqual(expect.objectContaining({ name: invitationIndex, unique: 1, partial: 1 }));
  expect((await sql(`PRAGMA index_info('${invitationIndex}')`).all<{ name: string }>()).results.map(({ name }) => name))
    .toEqual(["invitation_id"]);
});

const token = "a".repeat(64);
const email = "invited@example.test";
const preauth = [token, 1, 1801];
const invitation = [token, "invitation", "student_invitation", email, 1, 259201, null, null];
const insertPreauth = (...values: unknown[]) => sql("INSERT INTO student_auth_preauth VALUES (?,?,?)").bind(...values);
const insertInvitation = (...values: unknown[]) => sql("INSERT INTO student_invitations VALUES (?,?,?,?,?,?,?,?)").bind(...values);

it("[#1191 D1] fixed TTLs, hash and purpose constraints, and pending uniqueness independent of expiry", async () => {
  await db.batch([insertPreauth(...preauth), insertInvitation(...invitation)]);
  expect(await rows("student_auth_preauth")).toEqual([{ token_hash: token, created_at: 1, expires_at: 1801 }]);
  expect(await rows("student_invitations")).toEqual([{
    token_hash: token, invitation_id: "invitation", purpose: "student_invitation",
    recipient_email: email, created_at: 1, expires_at: 259201, consumed_at: null, superseded_at: null,
  }]);

  await expect(insertPreauth(...preauth).run()).rejects.toThrow(/UNIQUE/);
  await expect(insertInvitation(token, "other", ...invitation.slice(2)).run()).rejects.toThrow(/UNIQUE/);

  for (const hash of ["b".repeat(63), "b".repeat(65), "B" + "b".repeat(63), "g" + "b".repeat(63)]) {
    await expect(insertPreauth(hash, 1, 1801).run()).rejects.toThrow(/CHECK/);
    await expect(insertInvitation(hash, "other", ...invitation.slice(2)).run()).rejects.toThrow(/CHECK/);
  }
  const newHash = "b".repeat(64);
  for (const expires of [1800, 1802]) {
    await expect(insertPreauth(newHash, 1, expires).run()).rejects.toThrow(/CHECK/);
  }
  const other = [newHash, "other", ...invitation.slice(2)];
  for (const expires of [259200, 259202]) {
    await expect(insertInvitation(...other.slice(0, 5), expires, null, null).run()).rejects.toThrow(/CHECK/);
  }
  await expect(insertInvitation(newHash, "other", "student_magic_register", ...invitation.slice(3)).run()).rejects.toThrow(/CHECK/);

  for (const [valid, insert, required] of [
    [[newHash, 1, 1801], insertPreauth, 3],
    [other, insertInvitation, 6],
  ] as const) {
    for (let column = 0; column < required; column++) {
      const invalid = Array.from(valid, (value, index) => index === column ? null : value);
      await expect(insert(...invalid).run()).rejects.toThrow(/NOT NULL/);
    }
  }

  // The original pending row expires well before the new candidate is created.
  // It still occupies the pending key until consumed or superseded.
  await expect(insertInvitation(newHash, "invitation", "student_invitation", email, 300000, 559200, null, null)
    .run()).rejects.toThrow(/UNIQUE/);
  expect(await rows("student_auth_preauth")).toHaveLength(1);
  expect(await rows("student_invitations")).toHaveLength(1);
  await db.batch([
    sql("UPDATE student_invitations SET consumed_at = 2 WHERE token_hash = ?").bind(token),
    insertInvitation(newHash, "invitation", "student_invitation", email, 1, 259201, null, 3),
    insertInvitation("c".repeat(64), "invitation", "student_invitation", email, 3, 259203, null, null),
    insertInvitation("d".repeat(64), "other", "student_invitation", email, 3, 259203, null, null),
  ]);
  expect((await sql(`SELECT invitation_id, consumed_at, superseded_at FROM student_invitations
    ORDER BY token_hash`).all()).results).toEqual([
    { invitation_id: "invitation", consumed_at: 2, superseded_at: null },
    { invitation_id: "invitation", consumed_at: null, superseded_at: 3 },
    { invitation_id: "invitation", consumed_at: null, superseded_at: null },
    { invitation_id: "other", consumed_at: null, superseded_at: null },
  ]);
  await integrity();
});
