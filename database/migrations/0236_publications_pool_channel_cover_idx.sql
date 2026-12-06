CREATE INDEX CONCURRENTLY IF NOT EXISTS publications_pool_channel_cover_idx
  ON publications (channel, timeline_at DESC, article_id DESC) INCLUDE (score, category, source_id, selected, visible_after)
  WHERE visibility = 'public' AND eligible;
