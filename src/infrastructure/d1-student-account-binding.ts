import type { GoogleFailure } from "../application/student-google-flow";
import { normalizeStudentEmail } from "../application/student-auth-primitives";

const binding = "(SELECT account_id FROM student_google_bindings WHERE issuer=? AND subject=?)";
const access = `a.role_scope,s.id,s.lifecycle,s.deleted_at,sa.access_state`;
const accessJoins = `LEFT JOIN students s ON s.id=a.student_id LEFT JOIN student_security_access sa ON sa.student_id=s.id`;
const revision = (include: boolean) => include ? ",sa.updated_at" : "";
const boundAccount = (id: string, includeRevision = false) => `(SELECT json_array(a.id,${access}${revision(includeRevision)})
  FROM student_accounts a ${accessJoins} WHERE a.id=${id})`;
const contact = (key = "?", includeRevision = false) => `(SELECT json_array(a.id,${access},c.student_id,c.email,c.email_key,c.verified_at${revision(includeRevision)})
  FROM student_contacts c LEFT JOIN student_accounts a ON a.student_id=c.student_id ${accessJoins} WHERE c.email_key=${key})`;
type Candidate = { binding: string | null; account: string | null; contact: string | null };
type Decision = { kind: "bound" | "link"; accountId: string } | { kind: "proof" };
function decide(row: Candidate, emailKey: string): Decision | GoogleFailure["code"] {
  if (row.binding === null && row.contact === null) return { kind: "proof" };
  const value = row.binding === null ? row.contact : row.account;
  if (value === null) return "INTEGRITY_STATE_UNAVAILABLE";
  const [id, role, student, lifecycle, deleted, accessState, owner, email, key, verified] = JSON.parse(value);
  if (typeof id !== "string" || !id || typeof student !== "string" || !student || role !== "student" ||
      !["active", "deleted"].includes(lifecycle) || !["active", "suspended"].includes(accessState) ||
      (lifecycle === "active" ? deleted !== null : !Number.isSafeInteger(deleted)) ||
      (row.binding === null && (owner !== student || typeof email !== "string" || email.trim() !== email ||
        key !== emailKey || normalizeStudentEmail(email)?.emailKey !== key || !Number.isSafeInteger(verified))) ||
      (row.binding !== null && row.binding !== id)) return "INTEGRITY_STATE_UNAVAILABLE";
  if (lifecycle !== "active" || accessState !== "active") return "AUTH_FLOW_INVALID";
  return { kind: row.binding === null ? "link" : "bound", accountId: id };
}

const issuance = `EXISTS (SELECT 1 FROM student_accounts a
  JOIN students s ON s.id=a.student_id JOIN student_security_access sa ON sa.student_id=s.id
  WHERE a.id=? AND a.role_scope='student' AND s.lifecycle='active'
    AND s.deleted_at IS NULL AND sa.access_state='active')`;

export { binding, boundAccount, contact, decide, issuance, type Candidate, type Decision };
