-- Redundant partial GIN index: reports_items_idx (0224) already indexes the exact same expression for all report kinds.
DROP INDEX CONCURRENTLY IF EXISTS reports_daily_items_idx;
