-- Redundant small selected index: publications_selected_sort_idx (0018) indexes the same ~0.5% selected subset.
DROP INDEX CONCURRENTLY IF EXISTS publications_selected_timeline_idx;
