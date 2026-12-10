CREATE TABLE student_registration_proofs (
  preauth_hash TEXT PRIMARY KEY NOT NULL REFERENCES student_auth_preauth(token_hash)
    CHECK (length(preauth_hash) = 64 AND preauth_hash NOT GLOB '*[^0-9a-f]*'),
  source_flow_id TEXT NOT NULL,
  source_purpose TEXT NOT NULL CHECK (source_purpose IN ('student_google_login','student_magic_register')),
  issuer TEXT, subject TEXT,
  email TEXT NOT NULL, email_key TEXT NOT NULL,
  invitation_hash TEXT REFERENCES student_invitations(token_hash)
    CHECK (invitation_hash IS NULL OR (length(invitation_hash) = 64 AND invitation_hash NOT GLOB '*[^0-9a-f]*')),
  created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,
  CHECK (expires_at > created_at),
  CHECK ((source_purpose = 'student_google_login' AND issuer IS NOT NULL AND subject IS NOT NULL) OR
         (source_purpose = 'student_magic_register' AND issuer IS NULL AND subject IS NULL))
);
CREATE TABLE student_auth_rate_events (
  id TEXT PRIMARY KEY NOT NULL,
  bucket TEXT NOT NULL CHECK (bucket IN ('magic_source','magic_destination','google_source')),
  key_hash TEXT NOT NULL CHECK (length(key_hash) = 64 AND key_hash NOT GLOB '*[^0-9a-f]*'),
  accepted_at INTEGER NOT NULL
);
CREATE INDEX ix_student_auth_rate_window
  ON student_auth_rate_events(bucket, key_hash, accepted_at);
