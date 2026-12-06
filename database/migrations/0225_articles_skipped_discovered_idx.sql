CREATE INDEX CONCURRENTLY IF NOT EXISTS articles_skipped_discovered_idx ON articles (discovered_at DESC) WHERE processing_state = 'skipped';
