CREATE INDEX CONCURRENTLY IF NOT EXISTS publications_pool_published_cover_idx
  ON publications (coalesce(published_at, discovered_at) DESC, article_id DESC) INCLUDE (score, channel, category, source_id, selected, visible_after)
  WHERE visibility = 'public' AND eligible;
