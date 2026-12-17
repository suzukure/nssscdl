// Match Google start: capture even claimed flows, without copying their verifier.
const pending = "preauth_hash=? AND consumed_at IS NULL AND superseded_at IS NULL";
const retained = "json_array(id,purpose,state_hash,nonce_hash,redirect_uri,invitation_hash,created_at,expires_at,claimed_at)";
const oldFlows = `(SELECT json_group_array(item) FROM
  (SELECT ${retained} AS item FROM student_google_flows WHERE ${pending} ORDER BY id))`;
const proof = `(SELECT json_array(source_flow_id,source_purpose,created_at,expires_at)
  FROM student_registration_proofs WHERE preauth_hash=?)`;
const field = (key: string) => `json_extract(expected_read_set,'$.${key}')`;

const replaced = `NOT EXISTS (SELECT 1 FROM json_each(expected_read_set,'$.flows') f WHERE NOT EXISTS
    (SELECT 1 FROM student_google_flows WHERE id=json_extract(f.value,'$[0]') AND preauth_hash=?
      AND ${retained}=f.value AND consumed_at IS NULL AND superseded_at=captured_at AND code_verifier IS NULL))`;

export { pending, oldFlows, proof, field, replaced };
