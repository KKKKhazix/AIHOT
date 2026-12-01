CREATE INDEX CONCURRENTLY IF NOT EXISTS publications_searchable_updated_idx ON publications (updated_at, article_id) WHERE eligible OR selected;
