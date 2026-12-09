-- Records per-article image URLs that could not be visually verified so public exits strip only those images without suppressing full text.
ALTER TABLE publications ADD COLUMN IF NOT EXISTS stripped_images text[] NOT NULL DEFAULT '{}'::text[];
