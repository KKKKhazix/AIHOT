-- Redundant small selected index: publications_selected_sort_idx (0018) already indexes all public selected rows (~5k rows).
DROP INDEX CONCURRENTLY IF EXISTS publications_selected_published_idx;
