-- source_key points to the Telegram message an expense came from. If Telegram
-- delivers that message again, the expense is not recorded twice.
ALTER TABLE expenses
  ADD COLUMN source_key TEXT,
  ADD COLUMN updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  ADD CONSTRAINT expenses_source_key_unique UNIQUE (user_id, source_key),
  -- NOT VALID: old rows may hold values that were never checked.
  ADD CONSTRAINT expenses_currency_check
    CHECK (currency IN ('UAH', 'USD', 'EUR')) NOT VALID,
  ADD CONSTRAINT expenses_category_check
    CHECK (category IN ('food', 'groceries', 'cafe', 'transport', 'entertainment',
                        'clothing', 'utilities', 'health', 'other')) NOT VALID;

-- A deletion waits here until the user presses the button.
CREATE TABLE pending_deletions (
  id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id    BIGINT      NOT NULL,
  expense_id INTEGER     NOT NULL REFERENCES expenses (id) ON DELETE CASCADE,
  expires_at TIMESTAMPTZ NOT NULL
);

-- JSON, not JSONB: JSONB reorders keys, and the history must be replayed unchanged.
CREATE TABLE conversations (
  user_id     BIGINT PRIMARY KEY,
  fingerprint TEXT        NOT NULL,
  turns       INTEGER     NOT NULL,
  messages    JSON        NOT NULL,
  updated_at  TIMESTAMPTZ NOT NULL
);
