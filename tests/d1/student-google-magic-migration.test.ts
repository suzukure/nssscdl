import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, expect, it } from "vitest";

const db = env.AUTH_DB;
const sql = (query: string) => db.prepare(query);
const googleTable = "student_google_flows";
const magicTable = "student_magic_challenges";
const newTables = [googleTable, magicTable];
const hash = (digit: string) => digit.repeat(64);
const preauth = hash("b");
const otherPreauth = hash("c");
const invitation = hash("d");
const createdAt = Math.floor(Date.now() / 1000) - 1000;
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
  const [preauthMigration, googleMagicMigration] = env.AUTH_FLOW_MIGRATIONS;
  const newMigrations = [googleMagicMigration];
  const upgradeBase = [...env.RESERVATION_MIGRATIONS, ...env.PROVIDER_MIGRATIONS, preauthMigration];
  const oldMigrations = [...env.AUTH_MIGRATIONS, ...upgradeBase];
  const versions = oldMigrations.map((migration: { name: string }) => migration.name.slice(0, 4));
  expect(versions).toEqual(Array.from({ length: 14 }, (_, i) => String(i + 1).padStart(4, "0")));
  expect(newMigrations.map((migration: { name: string }) => migration.name))
    .toEqual(["0015_student_google_magic_flows.sql"]);

  await applyD1Migrations(db, upgradeBase);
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
    sql("INSERT INTO student_auth_preauth VALUES (?,?,?),(?,?,?)")
      .bind(preauth, createdAt, createdAt + 1800, otherPreauth, createdAt, createdAt + 1800),
    sql("INSERT INTO student_invitations VALUES (?,'invitation','student_invitation','invited@example.test',?,?,NULL,NULL)")
      .bind(invitation, createdAt, createdAt + 259200),
  ]);
  await integrity();
  const oldObjects = await schema();
  expect(oldObjects.map(({ name }) => name)).toEqual(expect.arrayContaining([
    "student_auth_preauth", "student_invitations", "ux_student_invitation_pending",
  ]));
  const oldTables = oldObjects.filter(({ type }) => type === "table").map(({ name }) => name);
  expect(oldTables).toHaveLength(23);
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
    ["table", googleTable], ["table", magicTable],
    ["index", "ux_student_google_pending"], ["index", "ux_student_magic_pending"],
  ]);
  expect(objects.filter(({ tbl_name }) => !newTables.includes(tbl_name))).toEqual(oldObjects);
  expect(await Promise.all(oldTables.map(rows))).toEqual(oldRows);
  expect((await view()).results).toEqual(oldView);
  const upgradedLedger = (await ledger()).results;
  expect(upgradedLedger.slice(0, -1)).toEqual(oldLedger);
  expect(upgradedLedger.at(-1)?.name).toBe("0015_student_google_magic_flows.sql");
  expect(await Promise.all(newTables.map(rows))).toEqual([[], []]);
  await integrity();
});

const google = {
  id: "google", preauth_hash: preauth, purpose: "student_google_login",
  state_hash: hash("1"), nonce_hash: hash("2"), code_verifier: "fixture-verifier",
  redirect_uri: "https://student.example.test/api/auth/student/google/callback",
  invitation_hash: invitation, created_at: createdAt, expires_at: createdAt + 600,
  claimed_at: null, consumed_at: null, superseded_at: null,
};
const magic = {
  token_hash: hash("3"), purpose: "student_magic_login", account_id: "account",
  email: "fixture@example.test", email_key: "fixture@example.test", invitation_hash: invitation,
  created_at: createdAt, expires_at: createdAt + 900, consumed_at: null, superseded_at: null,
};
const register = {
  ...magic, purpose: "student_magic_register", account_id: null,
  email: "invited@example.test", email_key: "invited@example.test",
};
function insert(table: string, row: Record<string, unknown>) {
  const columns = Object.keys(row);
  return sql(`INSERT INTO ${table} (${columns.join(",")}) VALUES (${columns.map(() => "?").join(",")})`)
    .bind(...Object.values(row));
}

it("[#1193 DDL] exact columns, primary keys, foreign keys and pending index keys", async () => {
  for (const { table, row, nullable, integers, pk, refs, index, key } of [
    {
      table: googleTable, row: google, nullable: ["code_verifier", "invitation_hash", "claimed_at", "consumed_at", "superseded_at"],
      integers: ["created_at", "expires_at", "claimed_at", "consumed_at", "superseded_at"], pk: "id",
      refs: [["preauth_hash", "student_auth_preauth", "token_hash"], ["invitation_hash", "student_invitations", "token_hash"]],
      index: "ux_student_google_pending", key: "preauth_hash",
    },
    {
      table: magicTable, row: magic, nullable: ["account_id", "invitation_hash", "consumed_at", "superseded_at"],
      integers: ["created_at", "expires_at", "consumed_at", "superseded_at"], pk: "token_hash",
      refs: [["account_id", "student_accounts", "id"], ["invitation_hash", "student_invitations", "token_hash"]],
      index: "ux_student_magic_pending", key: "email_key",
    },
  ]) {
    const columns = (await sql(`PRAGMA table_info('${table}')`)
      .all<{ name: string; type: string; notnull: number; pk: number; dflt_value: string | null }>()).results;
    expect(columns.map((col) => [col.name, col.type, col.notnull, col.pk, col.dflt_value]))
      .toEqual(Object.keys(row).map((name) => [name, integers.includes(name) ? "INTEGER" : "TEXT",
        nullable.includes(name) ? 0 : 1, Number(name === pk), null]));
    const foreignKeys = (await sql(`PRAGMA foreign_key_list('${table}')`)
      .all<{ from: string; table: string; to: string; on_delete: string; on_update: string }>()).results;
    expect(foreignKeys.map((fk) => [fk.from, fk.table, fk.to, fk.on_delete, fk.on_update]).sort())
      .toEqual(refs.map((ref) => [...ref, "NO ACTION", "NO ACTION"]).sort());
    expect((await sql(`PRAGMA index_list('${table}')`).all()).results)
      .toContainEqual(expect.objectContaining({ name: index, unique: 1, partial: 1 }));
    expect((await sql(`PRAGMA index_info('${index}')`).all<{ name: string }>()).results.map(({ name }) => name))
      .toEqual([key]);
  }
});

it("[#1193 D1] rejects malformed hashes, required NULLs, purpose, TTL and missing FK parents", async () => {
  for (const { table, row, hashes, required, missing, ttl } of [
    {
      table: googleTable, row: google, hashes: ["preauth_hash", "state_hash", "nonce_hash", "invitation_hash"],
      required: ["id", "preauth_hash", "purpose", "state_hash", "nonce_hash", "redirect_uri", "created_at", "expires_at"],
      missing: { preauth_hash: hash("e"), invitation_hash: hash("e") }, ttl: 600,
    },
    {
      table: magicTable, row: magic, hashes: ["token_hash", "invitation_hash"],
      required: ["token_hash", "purpose", "email", "email_key", "created_at", "expires_at"],
      missing: { account_id: "missing-account", invitation_hash: hash("e") }, ttl: 900,
    },
  ]) {
    for (const column of hashes) {
      for (const bad of ["a".repeat(63), "a".repeat(65), "A" + "a".repeat(63), "g" + "a".repeat(63)]) {
        await expect(insert(table, { ...row, [column]: bad }).run()).rejects.toThrow(/CHECK/);
      }
    }
    for (const column of required) {
      await expect(insert(table, { ...row, [column]: null }).run()).rejects.toThrow(/NOT NULL/);
    }
    for (const [column, value] of Object.entries(missing)) {
      await expect(insert(table, { ...row, [column]: value }).run()).rejects.toThrow(/FOREIGN KEY/);
    }
    for (const offset of [-1, 1]) {
      await expect(insert(table, { ...row, expires_at: row.created_at + ttl + offset }).run()).rejects.toThrow(/CHECK/);
    }
    await expect(insert(table, { ...row, purpose: "student_invitation" }).run()).rejects.toThrow(/CHECK/);
  }
  await expect(insert(magicTable, { ...magic, account_id: null }).run()).rejects.toThrow(/CHECK/);
  await expect(insert(magicTable, { ...register, account_id: "account" }).run()).rejects.toThrow(/CHECK/);
  expect(await Promise.all(newTables.map(rows))).toEqual([[], []]);
});

it("[#1193 D1] Google pending is per pre-auth, and global state uniqueness includes history", async () => {
  const noInvitation = { ...google, id: "other", state_hash: hash("4"), preauth_hash: otherPreauth,
    invitation_hash: null, code_verifier: null };
  await db.batch([insert(googleTable, google), insert(googleTable, noInvitation)]);
  expect(await rows(googleTable)).toEqual([google, noInvitation]);
  await expect(insert(googleTable, { ...google, state_hash: hash("5"), claimed_at: createdAt + 1 }).run())
    .rejects.toThrow(/UNIQUE.*student_google_flows.id/);

  const replacement = { ...google, id: "replacement", state_hash: hash("5"), created_at: createdAt + 601, expires_at: createdAt + 1201 };
  await expect(insert(googleTable, replacement).run()).rejects.toThrow(/UNIQUE.*student_google_flows.preauth_hash/);
  const claimed = { ...google, claimed_at: createdAt + 1 };
  const consumed = { ...google, id: "consumed", state_hash: hash("6"), consumed_at: createdAt + 1 };
  const superseded = { ...google, id: "superseded", state_hash: hash("7"), superseded_at: createdAt + 1 };
  await db.batch([
    sql("UPDATE student_google_flows SET claimed_at = ? WHERE id = ?").bind(claimed.claimed_at, google.id),
    insert(googleTable, replacement), insert(googleTable, consumed), insert(googleTable, superseded),
  ]);
  await expect(insert(googleTable, { ...noInvitation, id: "replay", state_hash: google.state_hash, claimed_at: createdAt + 1 }).run())
    .rejects.toThrow(/UNIQUE.*student_google_flows.state_hash/);
  expect(await rows(googleTable)).toEqual([claimed, noInvitation, replacement, consumed, superseded]);
  await integrity();
});

it("[#1193 D1] Magic pending spans purposes on email_key even when an old challenge has expired", async () => {
  const registerWithInvitation = { ...register, token_hash: hash("4") };
  const loginWithoutInvitation = { ...magic, token_hash: hash("5"), invitation_hash: null, consumed_at: createdAt + 1 };
  await db.batch([insert(magicTable, magic), insert(magicTable, registerWithInvitation), insert(magicTable, loginWithoutInvitation)]);
  expect(await rows(magicTable)).toEqual([magic, registerWithInvitation, loginWithoutInvitation]);
  await expect(insert(magicTable, { ...register, invitation_hash: null, superseded_at: createdAt + 1 }).run())
    .rejects.toThrow(/UNIQUE.*student_magic_challenges.token_hash/);

  const registerWithoutInvitation = { ...register, token_hash: hash("6"), email: "fixture@EXAMPLE.TEST", email_key: magic.email_key,
    invitation_hash: null, created_at: createdAt + 901, expires_at: createdAt + 1801 };
  await expect(insert(magicTable, registerWithoutInvitation).run())
    .rejects.toThrow(/UNIQUE.*student_magic_challenges.email_key/);
  const superseded = { ...magic, superseded_at: registerWithoutInvitation.created_at };
  await db.batch([
    sql("UPDATE student_magic_challenges SET superseded_at = ? WHERE token_hash = ?").bind(superseded.superseded_at, magic.token_hash),
    insert(magicTable, registerWithoutInvitation),
  ]);
  expect(await rows(magicTable)).toEqual([superseded, registerWithInvitation, loginWithoutInvitation, registerWithoutInvitation]);
  await integrity();
});
