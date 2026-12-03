import type { Db } from '../db/db.ts';
import type { DateRange } from './dates.ts';

export const CATEGORIES = [
  'food',
  'groceries',
  'cafe',
  'transport',
  'entertainment',
  'clothing',
  'utilities',
  'health',
  'other',
] as const;
export const CURRENCIES = ['UAH', 'USD', 'EUR'] as const;

export type Category = (typeof CATEGORIES)[number];
export type Currency = (typeof CURRENCIES)[number];

/** Amounts leave the database as strings: totals must not go through floating point. */
export interface Expense {
  id: number;
  amount: string;
  currency: string;
  category: string;
  description: string | null;
  spent_at: string;
}

export interface NewExpense {
  amount: number;
  currency: Currency;
  category: Category;
  description?: string | undefined;
  spentAtLocal: string;
  sourceKey: string;
}

export interface ExpenseChanges {
  amount?: number | undefined;
  currency?: Currency | undefined;
  category?: Category | undefined;
  description?: string | undefined;
  spentAtLocal?: string | undefined;
}

export interface ExpenseFilter {
  range: DateRange;
  category?: Category | undefined;
  currency?: Currency | undefined;
  search?: string | undefined;
}

export type GroupBy = 'category' | 'day' | 'month' | 'none';

export interface CurrencySummary {
  currency: string;
  total: string;
  count: number;
  groups: { key: string; total: string; count: number }[];
}

const CONFIRMATION_MINUTES = 15;

/** Columns of an Expense. $1 is always the time zone. */
const COLUMNS = `e.id, e.amount::text AS amount, e.currency, e.category, e.description,
  to_char(e.spent_at AT TIME ZONE $1::text, 'YYYY-MM-DD HH24:MI') AS spent_at`;

/** Every method takes the user id from Telegram, never from the model. */
export class ExpenseRepository {
  private readonly db: Db;
  private readonly timeZone: string;

  constructor(db: Db, timeZone: string) {
    this.db = db;
    this.timeZone = timeZone;
  }

  /** Adding the same sourceKey again returns the first record instead of a new one. */
  async add(userId: number, e: NewExpense): Promise<Expense> {
    const [inserted] = await this.db.query<Expense>(
      `INSERT INTO expenses AS e
         (user_id, amount, currency, category, description, spent_at, source_key)
       VALUES ($2, $3, $4, $5, $6, $7::timestamp AT TIME ZONE $1::text, $8)
       ON CONFLICT (user_id, source_key) DO NOTHING
       RETURNING ${COLUMNS}`,
      [
        this.timeZone,
        userId,
        e.amount,
        e.currency,
        e.category,
        e.description ?? null,
        e.spentAtLocal,
        e.sourceKey,
      ],
    );
    if (inserted) return inserted;

    const [existing] = await this.db.query<Expense>(
      `SELECT ${COLUMNS} FROM expenses e WHERE user_id = $2 AND source_key = $3`,
      [this.timeZone, userId, e.sourceKey],
    );
    if (!existing) throw new Error('Expense was neither inserted nor found');
    return existing;
  }

  async get(userId: number, id: number): Promise<Expense | null> {
    const [expense] = await this.db.query<Expense>(
      `SELECT ${COLUMNS} FROM expenses e WHERE user_id = $2 AND id = $3`,
      [this.timeZone, userId, id],
    );
    return expense ?? null;
  }

  async update(userId: number, id: number, changes: ExpenseChanges): Promise<Expense | null> {
    const [updated] = await this.db.query<Expense>(
      `UPDATE expenses e SET
         amount      = COALESCE($4::numeric, amount),
         currency    = COALESCE($5::text, currency),
         category    = COALESCE($6::text, category),
         description = COALESCE($7::text, description),
         spent_at    = COALESCE($8::timestamp AT TIME ZONE $1::text, spent_at),
         updated_at  = now()
       WHERE user_id = $2 AND id = $3
       RETURNING ${COLUMNS}`,
      [
        this.timeZone,
        userId,
        id,
        changes.amount ?? null,
        changes.currency ?? null,
        changes.category ?? null,
        changes.description ?? null,
        changes.spentAtLocal ?? null,
      ],
    );
    return updated ?? null;
  }

  async list(
    userId: number,
    filter: ExpenseFilter,
    limit: number,
  ): Promise<{ expenses: Expense[]; totalCount: number }> {
    const { where, params } = this.where(userId, filter);
    const rows = await this.db.query<Expense & { total_count: number }>(
      `SELECT ${COLUMNS}, COUNT(*) OVER ()::int AS total_count
         FROM expenses e
        WHERE ${where}
        ORDER BY e.spent_at DESC, e.id DESC
        LIMIT $${params.length + 1}`,
      [...params, limit],
    );
    return {
      expenses: rows.map(({ total_count: _, ...expense }) => expense),
      totalCount: rows[0]?.total_count ?? 0,
    };
  }

  /** Totals are kept per currency: adding dollars to hryvnias makes no sense. */
  async summarize(
    userId: number,
    filter: ExpenseFilter,
    groupBy: GroupBy,
  ): Promise<CurrencySummary[]> {
    const { where, params } = this.where(userId, filter);
    const local = 'e.spent_at AT TIME ZONE $1::text';
    const key = {
      category: 'e.category',
      day: `to_char(${local}, 'YYYY-MM-DD')`,
      month: `to_char(${local}, 'YYYY-MM')`,
      none: `''::text`,
    }[groupBy];
    const order = groupBy === 'category' ? 'SUM(amount) DESC, key' : 'key';

    const rows = await this.db.query<{
      currency: string;
      key: string;
      total: string;
      count: number;
      is_total: number;
    }>(
      `WITH picked AS (
         SELECT e.currency, e.amount, ${key} AS key FROM expenses e WHERE ${where}
       )
       SELECT currency, key, SUM(amount)::text AS total, COUNT(*)::int AS count,
              GROUPING(key)::int AS is_total
         FROM picked
        GROUP BY GROUPING SETS ((currency, key), (currency))
        ORDER BY currency, is_total DESC, ${order}`,
      params,
    );

    // Each currency starts with its total row, followed by its groups.
    const summaries: CurrencySummary[] = [];
    for (const { currency, key: group, total, count, is_total } of rows) {
      if (is_total) summaries.push({ currency, total, count, groups: [] });
      else if (groupBy !== 'none') summaries.at(-1)?.groups.push({ key: group, total, count });
    }
    return summaries;
  }

  /** Does not delete anything: the record waits for the user to press the button. */
  async requestDeletion(
    userId: number,
    expenseId: number,
  ): Promise<{ confirmationId: string; expense: Expense } | null> {
    const expense = await this.get(userId, expenseId);
    if (!expense) return null;

    await this.db.query('DELETE FROM pending_deletions WHERE expires_at < now()');
    const [pending] = await this.db.query<{ id: string }>(
      `INSERT INTO pending_deletions (user_id, expense_id, expires_at)
       VALUES ($1, $2, now() + make_interval(mins => $3::int)) RETURNING id`,
      [userId, expenseId, CONFIRMATION_MINUTES],
    );
    return { confirmationId: pending!.id, expense };
  }

  /** Returns null if the button is old, already used or belongs to someone else. */
  async confirmDeletion(userId: number, confirmationId: string): Promise<Expense | null> {
    return this.db.transaction(async (tx) => {
      const [pending] = await tx.query<{ expense_id: number }>(
        `DELETE FROM pending_deletions
          WHERE id = $1 AND user_id = $2 AND expires_at >= now() RETURNING expense_id`,
        [confirmationId, userId],
      );
      if (!pending) return null;
      const [deleted] = await tx.query<Expense>(
        `DELETE FROM expenses e WHERE user_id = $2 AND id = $3 RETURNING ${COLUMNS}`,
        [this.timeZone, userId, pending.expense_id],
      );
      return deleted ?? null;
    });
  }

  async cancelDeletion(userId: number, confirmationId: string): Promise<number | null> {
    const [cancelled] = await this.db.query<{ expense_id: number }>(
      'DELETE FROM pending_deletions WHERE id = $1 AND user_id = $2 RETURNING expense_id',
      [confirmationId, userId],
    );
    return cancelled?.expense_id ?? null;
  }

  private where(userId: number, f: ExpenseFilter): { where: string; params: unknown[] } {
    const params: unknown[] = [this.timeZone, userId];
    const bind = (value: unknown) => `$${params.push(value)}`;
    const dayStart = (day: string) => `((${day})::timestamp AT TIME ZONE $1::text)`;

    const conditions = [
      'e.user_id = $2',
      `e.spent_at < ${dayStart(`${bind(f.range.to)}::date + 1`)}`,
    ];
    if (f.range.from) conditions.push(`e.spent_at >= ${dayStart(`${bind(f.range.from)}::date`)}`);
    if (f.category) conditions.push(`e.category = ${bind(f.category)}`);
    if (f.currency) conditions.push(`e.currency = ${bind(f.currency)}`);
    if (f.search) {
      // % and _ are wildcards in LIKE. The user means the characters themselves.
      const literal = f.search.replace(/[\\%_]/g, '\\$&');
      conditions.push(`e.description ILIKE ${bind(`%${literal}%`)}`);
    }
    return { where: conditions.join(' AND '), params };
  }
}
