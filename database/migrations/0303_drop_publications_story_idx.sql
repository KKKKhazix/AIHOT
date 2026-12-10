-- Story-level publication lookups traverse facts_story_idx -> publications_fact_idx, avoiding a duplicate story_id B-tree on publications.
DROP INDEX CONCURRENTLY IF EXISTS publications_story_idx;
