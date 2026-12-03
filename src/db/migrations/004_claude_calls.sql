-- One row per answer from Claude. The daily limit is checked against these rows.
CREATE TABLE claude_calls (
  id                 BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  turn_id            UUID            NOT NULL,
  user_id            BIGINT          NOT NULL,
  kind               TEXT            NOT NULL CHECK (kind IN ('chat', 'receipt')),
  model              TEXT            NOT NULL,
  stop_reason        TEXT,
  input_tokens       INTEGER         NOT NULL,
  cache_write_tokens INTEGER         NOT NULL,
  cache_read_tokens  INTEGER         NOT NULL,
  output_tokens      INTEGER         NOT NULL,
  cost_usd           NUMERIC(14, 10) NOT NULL,
  duration_ms        INTEGER         NOT NULL,
  created_at         TIMESTAMPTZ     NOT NULL
);

CREATE INDEX idx_claude_calls_created_at ON claude_calls (created_at);
