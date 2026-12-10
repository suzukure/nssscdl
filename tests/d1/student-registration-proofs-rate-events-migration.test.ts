import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, expect, it } from "vitest";

const db = env.AUTH_DB;
const sql = (query: string) => db.prepare(query);
const proofTable = "student_registration_proofs";
const rateTable = "student_auth_rate_events";
const rateIndex = "ix_student_auth_rate_window";
const newTables = [proofTable, rateTable];
const hash = (digit: string) => digit.repeat(64);
const preauth = hash("b");
const otherPreauth = hash("c");
const invitation = hash("d");
const createdAt = Math.floor(Date.now() / 1000) - 60;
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
  const [preauthMigration, googleMagicMigration, proofRateMigration] = env.AUTH_FLOW_MIGRATIONS;
  const newMigrations = [proofRateMigration];
  const upgradeBase = [...env.RESERVATION_MIGRATIONS, ...env.PROVIDER_MIGRATIONS, preauthMigration, googleMagicMigration];
  const oldMigrations = [...env.AUTH_MIGRATIONS, ...upgradeBase];
  const versions = oldMigrations.map((migration: { name: string }) => migration.name.slice(0, 4));
  expect(versions).toEqual(Array.from({ length: 15 }, (_, i) => String(i + 1).padStart(4, "0")));
  expect(newMigrations.map((migration: { name: string }) => migration.name))
    .toEqual(["0016_student_registration_proofs_rate_events.sql"]);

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
    sql("INSERT INTO student_registration_settings VALUES (1,'open')"),
    sql("INSERT INTO student_auth_preauth VALUES (?,?,?),(?,?,?)")
      .bind(preauth, createdAt, createdAt + 1800, otherPreauth, createdAt, createdAt + 1800),
    sql("INSERT INTO student_invitations VALUES (?,'invitation','student_invitation','invited@example.test',?,?,NULL,NULL)")
      .bind(invitation, createdAt, createdAt + 259200),
    sql(`INSERT INTO student_google_flows VALUES
      ('google-flow',?,'student_google_login',?,?,NULL,'https://student.example.test/api/auth/student/google/callback',?,?,?,?,?,NULL)`)
      .bind(preauth, hash("1"), hash("2"), invitation, createdAt, createdAt + 600, createdAt, createdAt + 1),
    sql(`INSERT INTO student_magic_challenges VALUES
      (?,'student_magic_register',NULL,'invited@example.test','invited@example.test',NULL,?,?,?,NULL),
      (?,'student_magic_login','account','fixture@example.test','fixture@example.test',NULL,?,?,NULL,NULL)`)
      .bind(hash("3"), createdAt, createdAt + 900, createdAt + 1, hash("4"), createdAt, createdAt + 900),
  ]);
  await integrity();
  const oldObjects = await schema();
  expect(oldObjects.map(({ name }) => name)).toEqual(expect.arrayContaining([
    "student_google_flows", "student_magic_challenges", "ux_student_google_pending", "ux_student_magic_pending",
  ]));
  const oldTables = oldObjects.filter(({ type }) => type === "table").map(({ name }) => name);
  expect(oldTables).toHaveLength(25);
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
    ["index", rateIndex], ["table", rateTable], ["table", proofTable],
  ]);
  expect(objects.filter(({ tbl_name }) => !newTables.includes(tbl_name))).toEqual(oldObjects);
  expect(await Promise.all(oldTables.map(rows))).toEqual(oldRows);
  expect((await view()).results).toEqual(oldView);
  const upgradedLedger = (await ledger()).results;
  expect(upgradedLedger.slice(0, -1)).toEqual(oldLedger);
  expect(upgradedLedger.at(-1)?.name).toBe("0016_student_registration_proofs_rate_events.sql");
  expect(await Promise.all(newTables.map(rows))).toEqual([[], []]);
  await integrity();
});

function insert(table: string, row: Record<string, unknown>) {
  const columns = Object.keys(row);
  return sql(`INSERT INTO ${table} (${columns.join(",")}) VALUES (${columns.map(() => "?").join(",")})`)
    .bind(...Object.values(row));
}

const googleProof = {
  preauth_hash: preauth, source_flow_id: "google-flow", source_purpose: "student_google_login",
  issuer: "https://issuer.example.test", subject: "new-subject",
  email: "google@example.test", email_key: "google@example.test", invitation_hash: invitation,
  created_at: createdAt + 1, expires_at: createdAt + 600,
};
const magicProof = {
  ...googleProof, preauth_hash: otherPreauth, source_flow_id: hash("3"), source_purpose: "student_magic_register",
  issuer: null, subject: null, email: "invited@example.test", email_key: "invited@example.test", invitation_hash: null,
  expires_at: createdAt + 900,
};
const event = { id: "event", bucket: "magic_source", key_hash: hash("a"), accepted_at: createdAt };
const malformedHashes = [hash("a").slice(1), hash("a") + "a", "A" + "a".repeat(63), "g" + "a".repeat(63)];

it("[#1195 DDL] exact columns, keys and rate window index", async () => {
  for (const { table, row, integers, nullable, pk } of [
    { table: proofTable, row: googleProof, integers: ["created_at", "expires_at"],
      nullable: ["issuer", "subject", "invitation_hash"], pk: "preauth_hash" },
    { table: rateTable, row: event, integers: ["accepted_at"], nullable: [], pk: "id" },
  ]) {
    const columns = (await sql(`PRAGMA table_info('${table}')`)
      .all<{ name: string; type: string; notnull: number; pk: number; dflt_value: string | null }>()).results;
    expect(columns.map(({ name, type, notnull, pk, dflt_value }) => [name, type, notnull, pk, dflt_value]))
      .toEqual(Object.keys(row).map((name) => [name, integers.includes(name) ? "INTEGER" : "TEXT",
        nullable.includes(name) ? 0 : 1, Number(name === pk), null]));
  }
  const refs = (await sql(`PRAGMA foreign_key_list('${proofTable}')`)
    .all<{ from: string; table: string; to: string; on_delete: string; on_update: string }>()).results;
  expect(refs.map((fk) => [fk.from, fk.table, fk.to, fk.on_delete, fk.on_update]).sort()).toEqual([
    ["invitation_hash", "student_invitations", "token_hash", "NO ACTION", "NO ACTION"],
    ["preauth_hash", "student_auth_preauth", "token_hash", "NO ACTION", "NO ACTION"],
  ]);
  expect((await sql(`PRAGMA foreign_key_list('${rateTable}')`).all()).results).toEqual([]);
  const explicitIndexes = async (table: string) => (await sql(`PRAGMA index_list('${table}')`)
    .all<{ origin: string }>()).results.filter(({ origin }) => origin !== "pk");
  expect(await explicitIndexes(proofTable)).toEqual([]);
  expect(await explicitIndexes(rateTable)).toEqual([
    expect.objectContaining({ name: rateIndex, unique: 0, partial: 0, origin: "c" }),
  ]);
  expect((await sql(`PRAGMA index_info('${rateIndex}')`).all<{ name: string }>()).results.map(({ name }) => name))
    .toEqual(["bucket", "key_hash", "accepted_at"]);
});

it("[#1195 D1] rejects invalid proof shape, expiry and FK parents", async () => {
  for (const column of ["preauth_hash", "invitation_hash"]) {
    for (const value of malformedHashes) {
      await expect(insert(proofTable, { ...googleProof, [column]: value }).run()).rejects.toThrow(/CHECK/);
    }
    await expect(insert(proofTable, { ...googleProof, [column]: hash("e") }).run()).rejects.toThrow(/FOREIGN KEY/);
  }
  for (const column of ["preauth_hash", "source_flow_id", "source_purpose", "email", "email_key", "created_at", "expires_at"]) {
    await expect(insert(proofTable, { ...googleProof, [column]: null }).run()).rejects.toThrow(/NOT NULL/);
  }
  for (const invalid of [
    { source_purpose: "student_magic_login" },
    { expires_at: googleProof.created_at }, { expires_at: googleProof.created_at - 1 },
    { issuer: null }, { subject: null }, { issuer: null, subject: null },
  ]) {
    await expect(insert(proofTable, { ...googleProof, ...invalid }).run()).rejects.toThrow(/CHECK/);
  }
  for (const invalid of [{ issuer: googleProof.issuer }, { subject: googleProof.subject },
    { issuer: googleProof.issuer, subject: googleProof.subject }]) {
    await expect(insert(proofTable, { ...magicProof, ...invalid }).run()).rejects.toThrow(/CHECK/);
  }
  expect(await rows(proofTable)).toEqual([]);
});

it("[#1195 D1] accepts both proof purposes and reserves uniqueness for pre-auth", async () => {
  await db.batch([insert(proofTable, googleProof), insert(proofTable, magicProof)]);
  await expect(insert(proofTable, { ...googleProof, source_flow_id: "another-flow" }).run())
    .rejects.toThrow(/UNIQUE.*student_registration_proofs.preauth_hash/);
  expect(await rows(proofTable)).toEqual([googleProof, magicProof]);

  // Source matching and expiry calculation belong to §9.2, outside the DDL.
  const distinctPreauth = hash("f");
  const logicalReference = { ...googleProof, preauth_hash: distinctPreauth,
    source_flow_id: "logical-only", invitation_hash: null, expires_at: googleProof.created_at + 1 };
  const sameSource = { ...googleProof, preauth_hash: hash("0") };
  await db.batch([
    sql("INSERT INTO student_auth_preauth VALUES (?,?,?),(?,?,?)")
      .bind(distinctPreauth, createdAt, createdAt + 1800, sameSource.preauth_hash, createdAt, createdAt + 1800),
    insert(proofTable, logicalReference), insert(proofTable, sameSource),
  ]);
  expect(await rows(proofTable)).toEqual([googleProof, magicProof, logicalReference, sameSource]);
  await integrity();
});

it("[#1195 D1] rejects invalid rate event shape and permits multiple events in a window", async () => {
  for (const column of Object.keys(event)) {
    await expect(insert(rateTable, { ...event, [column]: null }).run()).rejects.toThrow(/NOT NULL/);
  }
  for (const key_hash of malformedHashes) {
    await expect(insert(rateTable, { ...event, key_hash }).run()).rejects.toThrow(/CHECK/);
  }
  await expect(insert(rateTable, { ...event, bucket: "other" }).run()).rejects.toThrow(/CHECK/);
  expect(await rows(rateTable)).toEqual([]);
  const events = [
    event, { ...event, id: "same-window" },
    { ...event, id: "magic-destination", bucket: "magic_destination" },
    { ...event, id: "google-source", bucket: "google_source", key_hash: hash("b") },
  ];
  await db.batch(events.map((row) => insert(rateTable, row)));
  await expect(insert(rateTable, { ...event, key_hash: hash("c") }).run())
    .rejects.toThrow(/UNIQUE.*student_auth_rate_events.id/);
  expect(await rows(rateTable)).toEqual(events);
  await integrity();
});
