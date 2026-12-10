import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll, expect, it } from "vitest";
import { seedTrustedStudents, checkTrustedSeedIntegrity } from "../fixtures/d1/trusted-student-seed";

// Independent file: no populated seed and no generic reset machinery.
const db = env.AUTH_DB;
const validation = { authSql: env.AUTH_INTEGRITY_SQL, reservationScans: env.RESERVATION_INTEGRITY_SCANS };
const sql = (query: string) => db.prepare(query);
const count = async () => {
  const tables = (await sql("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT IN ('d1_migrations','_cf_METADATA')")
    .all<{ name: string }>()).results;
  return Promise.all(tables.map(async ({ name }) => sql(`SELECT COUNT(*) AS n FROM ${name}`).first<number>("n")));
};
beforeAll(async () => { await applyD1Migrations(db, [...env.RESERVATION_MIGRATIONS, ...env.PROVIDER_MIGRATIONS, ...env.AUTH_FLOW_MIGRATIONS]); });

it.each(["student_session_identity_is_immutable", "ix_slots_month_start", "ix_google_bindings_account", "ux_student_invitation_pending",
  "ux_student_google_pending", "ux_student_magic_pending", "ix_student_auth_rate_window"])(
  "[#898 seed fail-closed] missing/changed schema object %s is rejected before writing", async (name) => {
    const object = await sql("SELECT type, sql FROM sqlite_master WHERE name=?").bind(name).first<{ type: string; sql: string }>();
    await sql(`DROP ${object!.type} ${name}`).run();
    try {
      // Matching name with weakened definition must also be rejected.
      await sql(object!.type === "trigger"
        ? `CREATE TRIGGER ${name} BEFORE UPDATE ON student_sessions BEGIN SELECT 1; END`
        : `CREATE INDEX ${name} ON lesson_slots(id)`).run();
      await expect(seedTrustedStudents(db, validation)).rejects.toThrow("TRUSTED_LOCAL_SEED_FAILED");
      expect((await count()).every((n) => n === 0)).toBe(true);
    } finally {
      await sql(`DROP ${object!.type} ${name}`).run();
      await sql(object!.sql).run();
    }
    await checkTrustedSeedIntegrity(db, validation);
  },
);

it("[#898 seed fail-closed] unknown table is rejected, not reset or silently ignored", async () => {
  await sql("CREATE TABLE unknown_seed_state (id TEXT)").run();
  try {
    await expect(seedTrustedStudents(db, validation)).rejects.toThrow("TRUSTED_LOCAL_SEED_FAILED");
    expect(await sql("SELECT COUNT(*) AS n FROM sqlite_master WHERE name='unknown_seed_state'").first("n")).toBe(1);
    expect((await count()).every((n) => n === 0)).toBe(true);
  } finally { await sql("DROP TABLE unknown_seed_state").run(); }
});

it("[#1173 seed fail-closed] a pre-existing registration mode is not an empty DB", async () => {
  await sql("INSERT INTO student_registration_settings VALUES (1,'invitation_only')").run();
  try {
    await expect(seedTrustedStudents(db, validation)).rejects.toThrow("TRUSTED_LOCAL_SEED_FAILED");
    expect(await sql("SELECT mode FROM student_registration_settings").first("mode")).toBe("invitation_only");
    expect(await sql("SELECT COUNT(*) AS n FROM students").first("n")).toBe(0);
  } finally { await sql("DELETE FROM student_registration_settings").run(); }
});

it.each([
  ["student_auth_preauth", `('${"a".repeat(64)}',1,1801)`],
  ["student_invitations", `('${"b".repeat(64)}','invitation','student_invitation','fixture@example.test',1,259201,NULL,NULL)`],
])("[#1191 seed fail-closed] pre-existing %s rows refuse seed", async (table, values) => {
  const read = async () => (await sql(`SELECT * FROM ${table}`).all()).results;
  await sql(`INSERT INTO ${table} VALUES ${values}`).run();
  try {
    const before = await read();
    await expect(seedTrustedStudents(db, validation)).rejects.toThrow("TRUSTED_LOCAL_SEED_FAILED");
    expect(await read()).toEqual(before);
    expect((await count()).reduce((total, n) => total + (n ?? 0), 0)).toBe(1);
  } finally { await sql(`DELETE FROM ${table}`).run(); }
});

it.each([
  ["student_google_flows", `INSERT INTO student_auth_preauth VALUES ('${"a".repeat(64)}',1,1801)`, `INSERT INTO student_google_flows VALUES ('flow','${"a".repeat(64)}','student_google_login','${"b".repeat(64)}','${"c".repeat(64)}',NULL,'https://student.example.test/api/auth/student/google/callback',NULL,1,601,NULL,NULL,NULL)`],
  ["student_magic_challenges", null, `INSERT INTO student_magic_challenges VALUES ('${"d".repeat(64)}','student_magic_register',NULL,'fixture@example.test','fixture@example.test',NULL,1,901,NULL,NULL)`],
  ["student_registration_proofs", `INSERT INTO student_auth_preauth VALUES ('${"a".repeat(64)}',1,1801)`, `INSERT INTO student_registration_proofs VALUES ('${"a".repeat(64)}','flow','student_google_login','https://issuer.example.test','subject','fixture@example.test','fixture@example.test',NULL,2,3)`],
  ["student_auth_rate_events", null, `INSERT INTO student_auth_rate_events VALUES ('event','magic_source','${"b".repeat(64)}',2)`],
])("[#1195 seed fail-closed] refuses nonempty %s", async (table, parent, insert) => {
  const read = async () => (await sql(`SELECT * FROM ${table}`).all()).results;
  await db.batch(parent ? [sql(parent), sql(insert)] : [sql(insert)]);
  try {
    const before = await read();
    expect(before).toHaveLength(1);
    await expect(seedTrustedStudents(db, validation)).rejects.toThrow("TRUSTED_LOCAL_SEED_FAILED");
    expect(await read()).toEqual(before);
    expect((await count()).reduce((total, n) => total + (n ?? 0), 0)).toBe(parent ? 2 : 1);
  } finally {
    const remove = sql(`DELETE FROM ${table}`);
    await db.batch(parent ? [remove, sql("DELETE FROM student_auth_preauth")] : [remove]);
  }
});

it("[#898 seed fail-closed] absent reservation migrations cannot be mistaken for the full Production schema", async () => {
  // Existing test-only AUTH_DB API wrapper, exposing an incomplete schema read.
  const missing = { prepare(query: string) { return db.prepare(query.startsWith("SELECT type, name, tbl_name, sql")
    ? query.replace("ORDER BY name", "AND name <> 'group_lessons' ORDER BY name") : query); },
  batch: db.batch.bind(db) };
  await expect(seedTrustedStudents(missing, validation)).rejects.toThrow("TRUSTED_LOCAL_SEED_FAILED");
  expect((await count()).every((n) => n === 0)).toBe(true);
});

it("[TC-NF-914-04 partial local D1 / #898] batch rollback and safe error omit raw SQL/cause without retry", async () => {
  let calls = 0;
  const failed = { prepare: db.prepare.bind(db), batch(statements: Parameters<typeof db.batch>[0]) {
    calls++;
    // Failure after all seed inserts: real local D1 must roll the batch back.
    return db.batch([...statements, sql("INSERT INTO missing_seed_failure_relation VALUES (1)")]);
  } };
  let failure: unknown;
  try { await seedTrustedStudents(failed, validation); } catch (error) { failure = error; }
  expect(failure instanceof Error && failure.message === "TRUSTED_LOCAL_SEED_FAILED" && !("cause" in failure)).toBe(true);
  expect(calls).toBe(1);
  expect((await count()).every((n) => n === 0)).toBe(true);
  await checkTrustedSeedIntegrity(db, validation);
});

it("[#898 seed fail-closed] concurrent data arriving after preflight aborts the entire batch without reset", async () => {
  let calls = 0;
  const raced = { prepare: db.prepare.bind(db), async batch(statements: Parameters<typeof db.batch>[0]) {
    calls++;
    await sql("INSERT INTO command_guards VALUES ('seed-race',0,'test-owned',1)").run();
    return db.batch(statements);
  } };
  try {
    await expect(seedTrustedStudents(raced, validation)).rejects.toThrow("TRUSTED_LOCAL_SEED_FAILED");
    expect(calls).toBe(1);
    expect(await sql("SELECT COUNT(*) AS n FROM students").first("n")).toBe(0);
    expect(await sql("SELECT COUNT(*) AS n FROM command_guards WHERE id='seed-race'").first("n")).toBe(1);
  } finally {
    // Remove only this test's injected row; seed itself never deletes anything.
    await sql("DELETE FROM command_guards WHERE id='seed-race'").run();
  }
});
