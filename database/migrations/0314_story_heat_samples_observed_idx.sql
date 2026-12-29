-- Find the live sampling boundaries directly even with a week of older reconstructed points.
CREATE INDEX CONCURRENTLY IF NOT EXISTS story_heat_samples_observed_idx ON story_heat_samples (sampled_at) WHERE NOT reconstructed;
