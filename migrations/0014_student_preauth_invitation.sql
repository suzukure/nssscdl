CREATE TABLE student_auth_preauth (
  token_hash TEXT PRIMARY KEY NOT NULL CHECK (length(token_hash) = 64 AND token_hash NOT GLOB '*[^0-9a-f]*'),
  created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,
  CHECK (expires_at = created_at + 1800)
);
CREATE TABLE student_invitations (
  token_hash TEXT PRIMARY KEY NOT NULL CHECK (length(token_hash) = 64 AND token_hash NOT GLOB '*[^0-9a-f]*'),
  invitation_id TEXT NOT NULL,
  purpose TEXT NOT NULL CHECK (purpose = 'student_invitation'),
  recipient_email TEXT NOT NULL,
  created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,
  consumed_at INTEGER, superseded_at INTEGER,
  CHECK (expires_at = created_at + 259200)
);
CREATE UNIQUE INDEX ux_student_invitation_pending ON student_invitations(invitation_id)
  WHERE consumed_at IS NULL AND superseded_at IS NULL;
