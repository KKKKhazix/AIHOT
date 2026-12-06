CREATE INDEX CONCURRENTLY IF NOT EXISTS publications_pool_timeline_cover_idx
  ON publications (timeline_at DESC, article_id DESC) INCLUDE (score, channel, category, source_id, selected, visible_after)
  WHERE visibility = 'public' AND eligible;
