-- Redundant 6-column INCLUDE cover index: publications_pool_timeline_cover_idx (0233) already includes channel.
DROP INDEX CONCURRENTLY IF EXISTS publications_pool_channel_cover_idx;
