-- Compact inline variable-length INT8 embedding storage (4B float32 BE norm + dims*1B int8, 0 TOAST).
ALTER TABLE embeddings ADD COLUMN IF NOT EXISTS vec_i8 bytea;
