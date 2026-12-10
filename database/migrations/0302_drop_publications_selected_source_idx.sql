-- Redundant admin-only selected source count index: publications_selected_sort_idx (0018) already narrows selected rows.
DROP INDEX CONCURRENTLY IF EXISTS publications_selected_source_idx;
