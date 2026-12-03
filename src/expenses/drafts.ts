import type { Db } from '../db/db.ts';
import { type Category, type Currency, type Expense, ExpenseRepository } from './repository.ts';

export interface Receipt {
  merchant: string | null;
  spentAtLocal: string;
  currency: Currency;
  total: number;
  items: { category: Category; amount: number; description: string }[];
  /** What the user should check before saving. */
  warnings: ('no_date' | 'no_currency' | 'not_split')[];
}

export interface Draft {
  draftId: string;
  receipt: Receipt;
}

const DRAFT_HOURS = 24;

/** Receipts that are read but not saved yet. */
export class DraftStore {
  private readonly db: Db;
  private readonly timeZone: string;

  constructor(db: Db, timeZone: string) {
    this.db = db;
    this.timeZone = timeZone;
  }

  async find(userId: number, sourceKey: string): Promise<Draft | null> {
    const [draft] = await this.db.query<Draft>(
      `SELECT id AS "draftId", receipt FROM receipt_drafts
        WHERE user_id = $1 AND source_key = $2 AND expires_at >= now()`,
      [userId, sourceKey],
    );
    return draft ?? null;
  }

  async create(userId: number, sourceKey: string, receipt: Receipt): Promise<Draft> {
    await this.db.query('DELETE FROM receipt_drafts WHERE expires_at < now()');
    const [row] = await this.db.query<{ id: string }>(
      `INSERT INTO receipt_drafts (user_id, source_key, receipt, expires_at)
       VALUES ($1, $2, $3::json, now() + make_interval(hours => $4::int)) RETURNING id`,
      [userId, sourceKey, JSON.stringify(receipt), DRAFT_HOURS],
    );
    return { draftId: row!.id, receipt };
  }

  /** Saves all expenses or none. Returns null if the button is old, used or someone else's. */
  async confirm(userId: number, draftId: string): Promise<Expense[] | null> {
    return this.db.transaction(async (tx) => {
      const [draft] = await tx.query<{ source_key: string; receipt: Receipt }>(
        `DELETE FROM receipt_drafts
          WHERE id = $1 AND user_id = $2 AND expires_at >= now() RETURNING source_key, receipt`,
        [draftId, userId],
      );
      if (!draft) return null;

      const { items, currency, spentAtLocal } = draft.receipt;
      const expenses = new ExpenseRepository(tx, this.timeZone);
      const saved: Expense[] = [];
      for (const [i, item] of items.entries()) {
        const sourceKey = `${draft.source_key}:${i}`;
        saved.push(await expenses.add(userId, { ...item, currency, spentAtLocal, sourceKey }));
      }
      return saved;
    });
  }

  async cancel(userId: number, draftId: string): Promise<boolean> {
    const rows = await this.db.query(
      'DELETE FROM receipt_drafts WHERE id = $1 AND user_id = $2 RETURNING id',
      [draftId, userId],
    );
    return rows.length > 0;
  }
}
