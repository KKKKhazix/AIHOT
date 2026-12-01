CREATE INDEX CONCURRENTLY IF NOT EXISTS publications_updated_idx ON publications (updated_at, article_id);
