CREATE INDEX CONCURRENTLY IF NOT EXISTS receipt_attempts_origin_started_idx ON receipt_attempts (origin, started_at DESC);
