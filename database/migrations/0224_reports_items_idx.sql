CREATE INDEX CONCURRENTLY IF NOT EXISTS reports_items_idx ON reports USING gin (jsonb_path_query_array(content, 'strict $.**.itemId'));
