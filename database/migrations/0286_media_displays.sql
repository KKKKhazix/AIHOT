-- Which upstream media each public article's pages show (media/revocations.ts): origin revokes an image only
-- once no public article shows it, and reinstates it as soon as one does.
CREATE TABLE IF NOT EXISTS media_displays (
  url_hash text NOT NULL,
  article_id text NOT NULL REFERENCES publications (article_id) ON DELETE CASCADE,
  url text NOT NULL,
  PRIMARY KEY (url_hash, article_id)
);
