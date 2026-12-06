CREATE INDEX CONCURRENTLY IF NOT EXISTS grouping_decisions_signal_unmatched_idx ON grouping_decisions (article_id, id DESC) WHERE verdict = 'signal-unmatched';
