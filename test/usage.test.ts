import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ExpenseAgent } from '../src/agent/agent.ts';
import { costUsd, type Model } from '../src/agent/pricing.ts';
import type { Db } from '../src/db/db.ts';
import { log, withLogFields } from '../src/log.ts';
import { createTestDb, scriptedClaude, type Step } from './helpers.ts';

const CALL_COST = 0.00032; // see USAGE in helpers.ts

let db: Db;
let now: Date;
let lines: any[];

beforeEach(async () => {
  db = await createTestDb();
  now = new Date('2026-12-02T10:00:00Z');
  lines = [];
  const remember = (line: string) => void lines.push(JSON.parse(line));
  vi.spyOn(console, 'log').mockImplementation(remember);
  vi.spyOn(console, 'error').mockImplementation(remember);
});

function agentWith(steps: Step[], dailyLimitUsd = 1) {
  const claude = scriptedClaude(steps);
  const agent = new ExpenseAgent({
    db,
    createMessage: claude.createMessage,
    model: 'claude-haiku-5-5',
    timeZone: 'Europe/Kyiv',
    dailyLimitUsd,
    now: () => now,
  });
  return { agent, requests: claude.requests };
}

const coffee = { tool: 'add_expense', input: { amount: 85, category: 'cafe' } };
const photo = { base64: 'AAAA', mediaType: 'image/jpeg' } as const;
const receipt = JSON.stringify({
  kind: 'receipt',
  merchant: 'Shop',
  date: '2026-12-01',
  time: null,
  currency: 'UAH',
  total: 85,
  parts: [{ category: 'cafe', amount: 85, description: 'coffee' }],
});
const logged = (event: string) => lines.filter((line) => line.event === event);

describe('price', () => {
  const none = { input: 0, cacheWrite: 0, cacheRead: 0, output: 0 };

  it.each<[Model, Partial<typeof none>, number]>([
    ['claude-haiku-4-5', { input: 1e6 }, 1],
    ['claude-haiku-4-5', { cacheWrite: 1e6 }, 1.25],
    ['claude-haiku-4-5', { cacheRead: 1e6 }, 0.1],
    ['claude-haiku-4-5', { output: 1e6 }, 5],
    ['claude-sonnet-5-5', { input: 1e6, output: 1e6 }, 12],
    ['claude-opus-5-5', { cacheRead: 1e6, output: 1e6 }, 20.2],
    ['claude-haiku-5-5', { input: 1000, cacheWrite: 800, cacheRead: 2000, output: 200 }, CALL_COST],
  ])('%s with %j costs $%d', (model, tokens, expected) => {
    expect(costUsd(model, { ...none, ...tokens })).toBeCloseTo(expected, 10);
  });

  it('is higher for the whole request when a Haiku 5.5 prompt is long', () => {
    const at = (cacheRead: number) =>
      costUsd('claude-haiku-5-5', { input: 10_000, cacheWrite: 10_000, cacheRead, output: 1000 });
    expect(at(80_000)).toBeCloseTo(0.001 + 0.00125 + 0.0008 + 0.0005, 10);
    expect(at(80_001)).toBeCloseTo(0.005 + 0.00625 + 0.00400005 + 0.0025, 10);
  });
});

describe('counting', () => {
  it('stores every call, with the calls of one message under one id', async () => {
    const { agent } = agentWith([[coffee], 'ok', receipt]);
    await agent.handleMessage(1, 'coffee 85', 'm1');
    await agent.handleReceipt(2, photo, 'm2');
    const rows = await db.query<any>(
      `SELECT turn_id, user_id::int, kind, model, stop_reason, input_tokens, cache_write_tokens,
              cache_read_tokens, output_tokens, cost_usd::float8 FROM claude_calls ORDER BY id`,
    );
    const common = {
      model: 'claude-haiku-5-5',
      input_tokens: 1000,
      cache_write_tokens: 800,
      cache_read_tokens: 2000,
      output_tokens: 200,
      cost_usd: CALL_COST,
    };
    expect(rows).toMatchObject([
      { ...common, user_id: 1, kind: 'chat', stop_reason: 'tool_use' },
      { ...common, user_id: 1, kind: 'chat', stop_reason: 'end_turn' },
      { ...common, user_id: 2, kind: 'receipt', stop_reason: 'end_turn' },
    ]);
    expect(rows[0].turn_id).toBe(rows[1].turn_id);
    expect(rows[2].turn_id).not.toBe(rows[0].turn_id);
  });

  it('keeps fractions of a cent', async () => {
    const { agent } = agentWith(Array(10).fill('ok'), 0.0031);
    for (let i = 0; i < 10; i++) await agent.handleMessage(1, 'hello', `m${i}`);
    const [row] = await db.query<any>('SELECT SUM(cost_usd)::float8 AS sum FROM claude_calls');
    expect(row.sum).toBeCloseTo(CALL_COST * 10, 10);
  });

  it('fails the message if its price cannot be stored', async () => {
    const { agent } = agentWith(['ok']);
    await db.exec('ALTER TABLE claude_calls ADD CONSTRAINT broken CHECK (false)');
    expect(await agent.handleMessage(1, 'hello', 'm1')).toMatchObject({ reason: 'error' });
  });
});

describe('daily limit', () => {
  it('stops chat and receipts of all users without calling Claude', async () => {
    const { agent, requests } = agentWith(['ok'], CALL_COST);
    expect(await agent.handleMessage(1, 'one', 'm1')).toMatchObject({ ok: true });
    expect(await agent.handleMessage(1, 'two', 'm2')).toMatchObject({ reason: 'limit' });
    expect(await agent.handleMessage(2, 'three', 'm3')).toMatchObject({ reason: 'limit' });
    expect(await agent.handleReceipt(2, photo, 'm4')).toEqual({ ok: false, reason: 'limit' });
    expect(requests).toHaveLength(1);
    expect(logged('daily_limit_reached')).toHaveLength(3);
  });

  it('stops in the middle of a message and says what is already saved', async () => {
    const { agent, requests } = agentWith([[coffee], 'ok'], CALL_COST);
    const result = await agent.handleMessage(1, 'coffee 85', 'm1');
    expect(result).toMatchObject({ reason: 'limit', saved: [{ amount: '85.00' }] });
    expect(requests).toHaveLength(1);
  });

  it('survives a restart', async () => {
    await agentWith(['ok'], CALL_COST).agent.handleMessage(1, 'one', 'm1');
    const { agent } = agentWith(['ok'], CALL_COST);
    expect(await agent.handleMessage(1, 'two', 'm2')).toMatchObject({ reason: 'limit' });
  });

  it('starts again at midnight of the local day', async () => {
    const { agent } = agentWith(['ok', 'ok'], CALL_COST);
    const at = (time: string, key: string) => {
      now = new Date(time);
      return agent.handleMessage(1, 'hello', key);
    };
    // Kyiv is two hours ahead of UTC in winter.
    expect(await at('2026-12-02T21:00:00Z', 'm1')).toMatchObject({ ok: true });
    expect(await at('2026-12-02T21:59:59Z', 'm2')).toMatchObject({ reason: 'limit' });
    expect(await at('2026-12-02T22:00:00Z', 'm3')).toMatchObject({ ok: true });
    expect(await at('2026-12-03T00:00:00Z', 'm4')).toMatchObject({ reason: 'limit' });
  });

  it('still saves a receipt that was read before the limit', async () => {
    const { agent } = agentWith([receipt], CALL_COST);
    const first = await agent.handleReceipt(1, photo, 'm1');
    expect(await agent.handleReceipt(1, photo, 'm1')).toEqual(first);
    if (!first.ok) throw new Error('Not read');
    expect(await agent.confirmReceipt(1, first.draft.draftId)).toHaveLength(1);
  });
});

describe('logs', () => {
  it('show every step of a message under one id', async () => {
    const wrong = { tool: 'add_expense', input: { amount: -1, category: 'cafe' } };
    const { agent } = agentWith([[wrong], [coffee], 'ok']);
    await agent.handleMessage(1, 'coffee 85', 'm1');
    expect(lines.map((l) => [l.event, l.result ?? l.stop])).toEqual([
      ['claude_call', 'tool_use'],
      ['tool_call', 'rejected'],
      ['claude_call', 'tool_use'],
      ['tool_call', 'ok'],
      ['claude_call', 'end_turn'],
      ['turn_done', 'ok'],
    ]);
    const { turn } = lines[0];
    for (const line of lines) expect(line).toMatchObject({ turn, user: 1, kind: 'chat' });
    expect(lines.at(-1)).toMatchObject({ calls: 3, cost_usd: 0.00096 });
    expect(lines[0]).toMatchObject({ call: 1, cost_usd: CALL_COST, tokens: { output: 200 } });
  });

  it('do not mix two users who write at the same time', async () => {
    const { agent } = agentWith(['ok', 'ok']);
    await Promise.all([
      agent.handleMessage(1, 'one', 'm1'),
      agent.handleMessage(2, 'two', 'm2'),
    ]);
    const done = logged('turn_done');
    expect(done.map((l) => l.user).toSorted()).toEqual([1, 2]);
    for (const { turn, user } of done) {
      expect(logged('claude_call').find((l) => l.turn === turn)).toMatchObject({ user });
    }
  });

  it('report a failed tool and a failed message', async () => {
    const { agent } = agentWith([[coffee], new Error('API is down')]);
    await db.exec('ALTER TABLE expenses RENAME TO hidden');
    await agent.handleMessage(1, 'coffee 85', 'm1');
    expect(logged('tool_failed')[0]).toMatchObject({ level: 'error', tool: 'add_expense' });
    expect(logged('turn_failed')[0].err.message).toBe('API is down');
    expect(logged('turn_done')[0].result).toBe('error');
  });

  it('report buttons', async () => {
    const { agent } = agentWith([receipt]);
    const result = await agent.handleReceipt(1, photo, 'm1');
    if (!result.ok) throw new Error('Not read');
    await agent.confirmReceipt(1, result.draft.draftId);
    await agent.confirmReceipt(1, result.draft.draftId);
    expect(logged('button')).toMatchObject([
      { user: 1, button: 'save', worked: true },
      { user: 1, button: 'save', worked: false },
    ]);
  });

  it('hold nothing the user wrote or spent', async () => {
    const secret = { amount: 98765, category: 'health', description: 'confidential' };
    const { agent } = agentWith([
      [{ tool: 'add_expense', input: secret }],
      [{ tool: 'add_expense', input: { ...secret, confidential: 1 } }],
      'Recorded: confidential 98765',
    ]);
    await agent.handleMessage(1, 'confidential 98765', 'm1');
    expect(lines.length).toBeGreaterThan(4);
    expect(JSON.stringify(lines)).not.toMatch(/confidential|98765/);
  });

  it.each([
    ['a Telegram token', 'GET https://api.telegram.org/file/bot123:AbC-d_9/x.jpg', 'AbC-d_9'],
    ['a Claude key', 'bad key sk-ant-api03-Zz_9-x', 'Zz_9'],
    ['a database password', 'cannot reach postgres://me:p4ss@host/db', 'p4ss'],
    ['a password with @', 'cannot reach postgresql://me:a@p4ss@host/db', 'p4ss'],
  ])('hide %s', (_, message, secret) => {
    log.error('failed', { err: new Error(message, { cause: new Error(message) }) });
    expect(lines[0].err.message).toContain('[hidden]');
    expect(JSON.stringify(lines)).not.toContain(secret);
  });

  it('leave out the extra data that library errors carry', () => {
    const err = Object.assign(new Error('Bad request'), {
      status: 400,
      requestID: 'req_1',
      detail: 'Failing row contains (confidential)',
      on: { payload: { text: 'confidential' } },
    });
    log.error('failed', { err });
    expect(lines[0].err).toMatchObject({ message: 'Bad request', status: 400, requestID: 'req_1' });
    expect(JSON.stringify(lines)).not.toContain('confidential');
  });

  it('never break the code that writes them', () => {
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    log.error('failed', { err: circular });
    log.error('failed', { err: Object.assign(new Error('x'), { code: 1n }) });
    expect(lines).toMatchObject([{ event: 'failed' }, { event: 'failed' }]);
  });

  it('do not share fields outside their block', () => {
    withLogFields({ turn: 'a' }, () => withLogFields({ user: 1 }, () => log.info('in')));
    log.info('out');
    expect(lines[0]).toMatchObject({ turn: 'a', user: 1 });
    expect(lines[1]).not.toHaveProperty('turn');
  });
});
