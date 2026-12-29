-- Existing rows and scheduled ticks are observations. A reconstructed point is chart history only.
ALTER TABLE story_heat_samples ADD COLUMN reconstructed boolean NOT NULL DEFAULT false;
