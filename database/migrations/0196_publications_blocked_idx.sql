CREATE INDEX CONCURRENTLY IF NOT EXISTS publications_blocked_idx ON publications (article_id) WHERE visibility = 'withdrawn' OR suppress_original;
