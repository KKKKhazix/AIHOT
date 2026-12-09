CREATE TABLE IF NOT EXISTS media_revocations (
  url_hash text PRIMARY KEY,
  expires_at timestamptz NOT NULL
);
