CREATE TABLE student_google_flows (
  id TEXT PRIMARY KEY NOT NULL,
  preauth_hash TEXT NOT NULL REFERENCES student_auth_preauth(token_hash)
    CHECK (length(preauth_hash) = 64 AND preauth_hash NOT GLOB '*[^0-9a-f]*'),
  purpose TEXT NOT NULL CHECK (purpose = 'student_google_login'),
  state_hash TEXT NOT NULL UNIQUE CHECK (length(state_hash) = 64 AND state_hash NOT GLOB '*[^0-9a-f]*'),
  nonce_hash TEXT NOT NULL CHECK (length(nonce_hash) = 64 AND nonce_hash NOT GLOB '*[^0-9a-f]*'),
  code_verifier TEXT, redirect_uri TEXT NOT NULL,
  invitation_hash TEXT REFERENCES student_invitations(token_hash)
    CHECK (invitation_hash IS NULL OR (length(invitation_hash) = 64 AND invitation_hash NOT GLOB '*[^0-9a-f]*')),
  created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,
  claimed_at INTEGER, consumed_at INTEGER, superseded_at INTEGER,
  CHECK (expires_at = created_at + 600)
);
CREATE UNIQUE INDEX ux_student_google_pending ON student_google_flows(preauth_hash)
  WHERE claimed_at IS NULL AND consumed_at IS NULL AND superseded_at IS NULL;
CREATE TABLE student_magic_challenges (
  token_hash TEXT PRIMARY KEY NOT NULL CHECK (length(token_hash) = 64 AND token_hash NOT GLOB '*[^0-9a-f]*'),
  purpose TEXT NOT NULL CHECK (purpose IN ('student_magic_login','student_magic_register')),
  account_id TEXT REFERENCES student_accounts(id),
  email TEXT NOT NULL, email_key TEXT NOT NULL,
  invitation_hash TEXT REFERENCES student_invitations(token_hash)
    CHECK (invitation_hash IS NULL OR (length(invitation_hash) = 64 AND invitation_hash NOT GLOB '*[^0-9a-f]*')),
  created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,
  consumed_at INTEGER, superseded_at INTEGER,
  CHECK (expires_at = created_at + 900),
  CHECK ((purpose = 'student_magic_login' AND account_id IS NOT NULL) OR
         (purpose = 'student_magic_register' AND account_id IS NULL))
);
CREATE UNIQUE INDEX ux_student_magic_pending ON student_magic_challenges(email_key)
  WHERE consumed_at IS NULL AND superseded_at IS NULL;
