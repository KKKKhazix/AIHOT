CREATE INDEX CONCURRENTLY IF NOT EXISTS analyses_article_revision_id_idx ON analyses (article_id, input_revision DESC, id DESC);
