-- Wide 6-column INCLUDE cover index on all eligible rows; /feed/all.xml and v1 mode=all&by=published are CDN-cached and covered by publications_pool_timeline_cover_idx.
DROP INDEX CONCURRENTLY IF EXISTS publications_pool_published_cover_idx;
