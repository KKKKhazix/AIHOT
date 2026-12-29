-- One observed value per active story and five-minute slot, retained for seven days.
CREATE TABLE story_heat_samples (
  story_id     bigint NOT NULL REFERENCES stories (id) ON DELETE CASCADE,
  sampled_at   timestamptz NOT NULL,
  heat         double precision NOT NULL,
  participants integer NOT NULL,
  PRIMARY KEY (story_id, sampled_at)
);
