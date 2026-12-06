CREATE INDEX CONCURRENTLY IF NOT EXISTS publications_pool_category_cover_idx
  ON publications (category, timeline_at DESC, article_id DESC) INCLUDE (score, channel, source_id, selected, visible_after)
  WHERE visibility = 'public' AND eligible;
