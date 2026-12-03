-- Same as the first version of the bot, so existing databases are adopted as is.
CREATE TABLE IF NOT EXISTS expenses (
  id          SERIAL PRIMARY KEY,
  user_id     BIGINT         NOT NULL,
  amount      NUMERIC(12, 2) NOT NULL CHECK (amount > 0),
  currency    TEXT           NOT NULL DEFAULT 'UAH',
  category    TEXT           NOT NULL,
  description TEXT,
  spent_at    TIMESTAMPTZ    NOT NULL DEFAULT NOW(),
  created_at  TIMESTAMPTZ    NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_expenses_user_spent_at
  ON expenses (user_id, spent_at DESC);
