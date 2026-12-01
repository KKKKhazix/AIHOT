CREATE INDEX CONCURRENTLY IF NOT EXISTS english_copy_updated_idx ON english_copy (updated_at, zh_hash) WHERE en IS NOT NULL;
