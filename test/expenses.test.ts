import { beforeEach, describe, expect, it } from 'vitest';
import { runTool, toolDefinitions, type TurnContext } from '../src/agent/tools.ts';
import type { Db } from '../src/db/db.ts';
import { migrate } from '../src/db/migrate.ts';
import { resolvePeriod } from '../src/expenses/dates.ts';
import { ExpenseRepository } from '../src/expenses/repository.ts';
import { createTestDb } from './helpers.ts';

const TZ = 'Europe/Kyiv';
const NOON = new Date('2026-12-02T10:00:00Z'); // Wednesday, 12:00 in Kyiv

let db: Db;
let messages = 0;

beforeEach(async () => {
  db = await createTestDb();
});

function turn(userId = 1, now = NOON): TurnContext {
  return {
    userId,
    messageKey: `m${messages++}`,
    now,
    timeZone: TZ,
    expenses: new ExpenseRepository(db, TZ),
    addCalls: 0,
    saved: [],
    confirmations: [],
  };
}

const add = (input: object, ctx = turn()) =>
  runTool('add_expense', { amount: 10, category: 'food', ...input }, ctx) as Promise<any>;
const summary = (input: object, ctx = turn()) =>
  runTool('get_summary', { period: 'all', ...input }, ctx) as Promise<any>;
const list = (input: object = {}, ctx = turn()) =>
  runTool('list_expenses', { period: 'all', ...input }, ctx) as Promise<any>;

/** For rows the tools themselves would refuse to create. */
const insertRaw = (spentAt: string, amount = 5) =>
  db.query('INSERT INTO expenses (user_id, amount, category, spent_at) VALUES (1, $1, $2, $3)', [
    amount,
    'food',
    spentAt,
  ]);

describe('money', () => {
  it('never adds different currencies together', async () => {
    await add({ amount: 500, category: 'cafe' });
    await add({ amount: 100, currency: 'USD', category: 'cafe' });
    const { currencies } = await summary({});
    expect(currencies).toEqual([
      {
        currency: 'UAH',
        total: '500.00',
        count: 1,
        groups: [{ key: 'cafe', total: '500.00', count: 1 }],
      },
      {
        currency: 'USD',
        total: '100.00',
        count: 1,
        groups: [{ key: 'cafe', total: '100.00', count: 1 }],
      },
    ]);
  });

  it('adds up exactly', async () => {
    for (const amount of [0.1, 0.2, 1234567.89]) await add({ amount });
    expect((await summary({ group_by: 'none' })).currencies[0].total).toBe('1234568.19');
  });

  it('counts every record, not only the ones a list shows', async () => {
    for (let i = 0; i < 60; i++) await insertRaw('2026-12-01T10:00:00Z', 1);
    const { currencies } = await summary({ group_by: 'none' });
    expect(currencies[0]).toMatchObject({ total: '60.00', count: 60 });
    expect(await list({ limit: 50 })).toMatchObject({ total_count: 60, has_more: true });
  });
});

describe('dates', () => {
  it('puts a purchase at 00:30 in Kyiv on the local day, not the UTC one', async () => {
    const justAfterMidnight = new Date('2026-12-01T22:30:00Z');
    const saved = await add({}, turn(1, justAfterMidnight));
    expect(saved.spent_at).toBe('2026-12-02 00:30');

    const today = { period: 'today', group_by: 'day' };
    const { currencies } = await summary(today, turn(1, justAfterMidnight));
    expect(currencies[0].groups).toEqual([{ key: '2026-12-02', total: '10.00', count: 1 }]);
  });

  it('splits months at local midnight, also in summer time', async () => {
    await insertRaw('2026-06-30T20:59:00Z', 1); // 30 June, 23:59
    await insertRaw('2026-06-30T21:00:00Z', 2); // 1 July, 00:00
    const { currencies } = await summary({ group_by: 'month' });
    expect(currencies[0].groups).toEqual([
      { key: '2026-06', total: '1.00', count: 1 },
      { key: '2026-07', total: '2.00', count: 1 },
    ]);
  });

  it('refuses to record the future', async () => {
    await expect(add({ spent_on: '2999-01-01' })).rejects.toThrow('future');
    await expect(add({ spent_time: '12:01' })).rejects.toThrow('future');
  });

  it('leaves old future records out of totals', async () => {
    await insertRaw('2999-01-01T00:00:00Z');
    expect((await summary({})).currencies).toEqual([]);
    const custom = { period: 'custom', date_to: '2999-12-31' };
    expect((await summary(custom)).currencies).toEqual([]);
  });

  it('uses the current time today and noon on other days', async () => {
    const early = turn(1, new Date('2026-12-02T06:15:00Z'));
    expect((await add({ spent_on: '2026-12-02' }, early)).spent_at).toBe('2026-12-02 08:15');
    expect((await add({ spent_on: '2026-12-01' })).spent_at).toBe('2026-12-01 12:00');
  });

  it.each([
    ['today', '2026-12-02', '2026-12-02'],
    ['yesterday', '2026-12-01', '2026-12-01'],
    ['this_week', '2026-11-30', '2026-12-02'],
    ['last_week', '2026-11-23', '2026-11-29'],
    ['last_7_days', '2026-11-26', '2026-12-02'],
    ['this_month', '2026-12-01', '2026-12-02'],
    ['last_month', '2026-11-01', '2026-11-30'],
    ['this_year', '2026-01-01', '2026-12-02'],
    ['last_year', '2025-01-01', '2025-12-31'],
    ['all', null, '2026-12-02'],
  ] as const)('resolves %s', (period, from, to) => {
    expect(resolvePeriod(period as any, '2026-12-02')).toMatchObject({ from, to });
  });

  it('resolves periods across new year and on Sunday', () => {
    expect(resolvePeriod('last_month', '2027-01-15')).toMatchObject({
      from: '2026-12-01',
      to: '2026-12-31',
    });
    expect(resolvePeriod('this_week', '2026-12-06').from).toBe('2026-11-30');
  });

  it('includes both ends of a custom period', async () => {
    const days = ['2026-03-31', '2026-04-01', '2026-04-30', '2026-05-01'];
    for (const spent_on of days) await add({ spent_on });
    const april = { period: 'custom', date_from: '2026-04-01', date_to: '2026-04-30' };
    expect((await summary(april)).currencies[0].count).toBe(2);
  });
});

describe('untrusted model input', () => {
  it.each([
    ['unknown category', { category: 'crypto' }],
    ['unknown currency', { currency: 'BTC' }],
    ['zero', { amount: 0 }],
    ['negative amount', { amount: -5 }],
    ['fractions of a cent', { amount: 0.005 }],
    ['an amount too large for the column', { amount: 1e12 }],
    ['an amount as text', { amount: '10' }],
    ['a day that does not exist', { spent_on: '2026-02-30' }],
    ['a time that does not exist', { spent_time: '24:00' }],
    ['an extra field', { user_id: 2 }],
  ])('refuses %s', async (_, input) => {
    await expect(add(input)).rejects.toThrow();
    expect((await list()).total_count).toBe(0);
  });

  it('accepts amounts that floating point cannot hold exactly', async () => {
    for (const amount of [1.15, 8.2, 19.99, 9_999_999_999]) await add({ amount });
    expect((await list()).total_count).toBe(4);
  });

  it('refuses periods that make no sense', async () => {
    const day = '2026-01-01';
    await expect(summary({ period: 'custom' })).rejects.toThrow('needs date_from');
    await expect(summary({ period: 'today', date_from: day })).rejects.toThrow('custom');
    await expect(
      summary({ period: 'custom', date_from: '2026-05-01', date_to: '2026-04-01' }),
    ).rejects.toThrow('after');
  });

  it('refuses a tool that does not exist', async () => {
    await expect(runTool('drop_table', {}, turn())).rejects.toThrow('Unknown tool');
  });

  it('describes every tool to the model with a closed schema', () => {
    for (const { input_schema } of toolDefinitions) {
      expect(input_schema).toMatchObject({ type: 'object', additionalProperties: false });
    }
  });
});

describe('search', () => {
  it('treats % and _ as plain characters', async () => {
    await add({ description: 'plain coffee' });
    await add({ description: '50%_off' });
    for (const search of ['%', '_']) {
      const { expenses } = await list({ search });
      expect(expenses.map((e: any) => e.description)).toEqual(['50%_off']);
    }
    expect((await list({ search: '\\' })).total_count).toBe(0);
  });
});

describe('records', () => {
  it('does not record a message twice, but keeps equal expenses of one message', async () => {
    const first = turn();
    await add({ amount: 50 }, first);
    await add({ amount: 50 }, first);
    const redelivered = { ...turn(), messageKey: first.messageKey };
    await add({ amount: 50 }, redelivered);
    await add({ amount: 50 }, redelivered);
    expect((await list()).total_count).toBe(2);
  });

  it('changes only the given fields', async () => {
    const { id } = await add({ amount: 200, description: 'taxi', category: 'transport' });
    expect(await runTool('update_expense', { id, amount: 250 }, turn())).toEqual({
      id,
      amount: '250.00',
      currency: 'UAH',
      category: 'transport',
      description: 'taxi',
      spent_at: '2026-12-02 12:00',
    });
  });

  it('keeps the day when only the time changes', async () => {
    const { id } = await add({ spent_on: '2026-11-20' });
    const updated = await runTool('update_expense', { id, spent_time: '18:30' }, turn());
    expect(updated).toMatchObject({ spent_at: '2026-11-20 18:30' });
  });

  it('keeps the time when only the day changes', async () => {
    const { id } = await add({ spent_on: '2026-11-20', spent_time: '18:30' });
    const updated = await runTool('update_expense', { id, spent_on: '2026-11-21' }, turn());
    expect(updated).toMatchObject({ spent_at: '2026-11-21 18:30' });
  });

  it('uses the current time when the kept time is still ahead today', async () => {
    const { id } = await add({ spent_on: '2026-11-20', spent_time: '18:30' });
    const updated = await runTool('update_expense', { id, spent_on: '2026-12-02' }, turn());
    expect(updated).toMatchObject({ spent_at: '2026-12-02 12:00' });
  });

  it('deletes only after confirmation, and only once', async () => {
    const { id } = await add({});
    const ctx = turn();
    await runTool('request_deletion', { id }, ctx);
    expect((await list()).total_count).toBe(1);

    const { confirmationId } = ctx.confirmations[0]!;
    expect(await ctx.expenses.confirmDeletion(1, confirmationId)).toMatchObject({ id });
    expect(await ctx.expenses.confirmDeletion(1, confirmationId)).toBeNull();
    expect((await list()).total_count).toBe(0);
  });

  it('keeps the record after cancelling or when the button is too old', async () => {
    const { id } = await add({});
    const ctx = turn();
    await runTool('request_deletion', { id }, ctx);
    const cancelled = ctx.confirmations[0]!.confirmationId;
    expect(await ctx.expenses.cancelDeletion(1, cancelled)).toBe(id);
    expect(await ctx.expenses.confirmDeletion(1, cancelled)).toBeNull();

    const later = turn();
    await runTool('request_deletion', { id }, later);
    await db.query("UPDATE pending_deletions SET expires_at = now() - interval '1 minute'");
    const expired = later.confirmations[0]!.confirmationId;
    expect(await later.expenses.confirmDeletion(1, expired)).toBeNull();
    expect((await list()).total_count).toBe(1);
  });

  it('never touches the records of another user', async () => {
    const { id } = await add({});
    const stranger = turn(2);
    const change = runTool('update_expense', { id, amount: 1 }, stranger);
    await expect(change).rejects.toThrow('not found');
    await expect(runTool('request_deletion', { id }, stranger)).rejects.toThrow('not found');
    expect(await list({}, stranger)).toMatchObject({ total_count: 0 });
    expect((await summary({}, stranger)).currencies).toEqual([]);

    const owner = turn();
    await runTool('request_deletion', { id }, owner);
    const { confirmationId } = owner.confirmations[0]!;
    expect(await stranger.expenses.confirmDeletion(2, confirmationId)).toBeNull();
    expect(await stranger.expenses.cancelDeletion(2, confirmationId)).toBeNull();
    expect((await list()).total_count).toBe(1);
    // The stranger's attempts must not use up the owner's button either.
    expect(await owner.expenses.confirmDeletion(1, confirmationId)).toMatchObject({ id });
  });
});

describe('migrations', () => {
  it('adopts a database of the first version with all its records', async () => {
    const old = await createTestDb({ migrated: false });
    await old.exec(`
      CREATE TABLE expenses (
        id SERIAL PRIMARY KEY, user_id BIGINT NOT NULL,
        amount NUMERIC(12, 2) NOT NULL CHECK (amount > 0),
        currency TEXT NOT NULL DEFAULT 'UAH', category TEXT NOT NULL, description TEXT,
        spent_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      INSERT INTO expenses (user_id, amount, currency, category) VALUES (1, 5, 'BTC', 'crypto');
    `);
    expect(await migrate(old)).toContain('001_expenses.sql');
    expect(await migrate(old)).toEqual([]);
    expect(await old.query('SELECT amount::text FROM expenses')).toEqual([{ amount: '5.00' }]);

    const change = { id: 1, amount: 6 };
    await expect(runTool('update_expense', change, turn())).rejects.toThrow('set category too');
    const valid = { ...change, category: 'other', currency: 'USD' };
    expect(await runTool('update_expense', valid, turn())).toMatchObject({ amount: '6.00' });
    await expect(
      old.query("INSERT INTO expenses (user_id, amount, category) VALUES (1, 5, 'crypto')"),
    ).rejects.toThrow();
  });
});
