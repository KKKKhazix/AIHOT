ALTER TABLE sources SET (autovacuum_vacuum_scale_factor = 0.02, autovacuum_analyze_scale_factor = 0.02, fillfactor = 70, autovacuum_vacuum_threshold = 20, autovacuum_analyze_threshold = 20);
