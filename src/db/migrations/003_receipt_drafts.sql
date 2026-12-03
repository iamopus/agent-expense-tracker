-- A receipt read from a photo waits here until the user presses the button.
CREATE TABLE receipt_drafts (
  id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id    BIGINT      NOT NULL,
  source_key TEXT        NOT NULL,
  receipt    JSON        NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  UNIQUE (user_id, source_key)
);
