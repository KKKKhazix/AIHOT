-- Redundant admin-only selected_ready_at index: admin realtime dashboard and 10m waitingSelectedNews scan the small eligible/selected subset without it.
DROP INDEX CONCURRENTLY IF EXISTS publications_selected_ready_idx;
