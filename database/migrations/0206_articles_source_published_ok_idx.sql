CREATE INDEX CONCURRENTLY IF NOT EXISTS articles_source_published_ok_idx ON articles (source_id, published_at DESC) WHERE body_status = 'ok';
