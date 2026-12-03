import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ExpenseAgent } from '../src/agent/agent.ts';
import type { Model } from '../src/agent/pricing.ts';
import type { Db } from '../src/db/db.ts';
import { createTestDb, scriptedClaude, type Step, toolResults, toolUse } from './helpers.ts';

let db: Db;
let now: Date;

beforeEach(async () => {
  db = await createTestDb();
  now = new Date('2026-12-02T10:00:00Z');
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

function agentWith(steps: Step[], model: Model = 'claude-haiku-5-5') {
  const claude = scriptedClaude(steps);
  const agent = new ExpenseAgent({
    db,
    createMessage: claude.createMessage,
    model,
    timeZone: 'Europe/Kyiv',
    dailyLimitUsd: 1,
    now: () => now,
  });
  return { agent, requests: claude.requests };
}

const coffee = { tool: 'add_expense', input: { amount: 85, category: 'cafe' } };
const count = async () =>
  (await db.query<{ n: number }>('SELECT COUNT(*)::int AS n FROM expenses'))[0]!.n;
const historyText = (request: { messages: unknown } | undefined) =>
  JSON.stringify(request!.messages);

describe('tool loop', () => {
  it('runs tools, shows their results to the model and returns its answer', async () => {
    const { agent, requests } = agentWith([[coffee], 'Recorded 85 UAH']);
    const result = await agent.handleMessage(1, 'coffee 85', 'm1');
    expect(result).toEqual({ ok: true, text: 'Recorded 85 UAH', confirmations: [] });
    expect(toolResults(requests[1]!)[0]!.content).toContain('"amount":"85.00"');
    expect(await count()).toBe(1);
  });

  it('answers all parallel calls in one message', async () => {
    const { agent, requests } = agentWith([[coffee, coffee], 'ok']);
    await agent.handleMessage(1, 'two coffees 85 each', 'm1');
    expect(requests[1]!.messages.at(-1)!.content).toHaveLength(2);
    expect(await count()).toBe(2);
  });

  it('lets the model fix its own mistake', async () => {
    const wrong = { tool: 'add_expense', input: { amount: 85, category: 'crypto' } };
    const { agent, requests } = agentWith([[wrong], [coffee], 'ok']);
    expect((await agent.handleMessage(1, 'coffee 85', 'm1')).ok).toBe(true);
    expect(toolResults(requests[1]!)[0]).toMatchObject({ is_error: true });
    expect(await count()).toBe(1);
  });

  it('does not show database errors to the model', async () => {
    const { agent, requests } = agentWith([[coffee], 'ok']);
    await db.exec('ALTER TABLE expenses RENAME TO hidden');
    await agent.handleMessage(1, 'coffee 85', 'm1');
    expect(toolResults(requests[1]!)[0]).toMatchObject({
      is_error: true,
      content: 'Internal error, not done',
    });
  });

  it('takes tools away on the last call, so it always ends with an answer', async () => {
    const listing = [{ tool: 'list_expenses', input: { period: 'all' } }];
    const { agent, requests } = agentWith([...Array.from({ length: 7 }, () => listing), 'Here is what I found']);
    expect(await agent.handleMessage(1, 'show them', 'm1')).toMatchObject({ text: 'Here is what I found' });
    expect(requests.map((r) => r.tool_choice?.type)).toEqual([...Array(7).fill(undefined), 'none']);
  });

  it.each([
    ['max_tokens', 'too_long'],
    ['refusal', 'refused'],
  ] as const)('does not run tools from an answer cut off by %s', async (stop, reason) => {
    const { agent } = agentWith([
      { stop, content: [toolUse('t', coffee.tool, coffee.input)] },
    ]);
    expect(await agent.handleMessage(1, 'coffee 85', 'm1')).toEqual({ ok: false, reason, saved: [] });
    expect(await count()).toBe(0);
  });

  it('reports an empty answer as a failure', async () => {
    const { agent } = agentWith([{ stop: 'end_turn' }]);
    expect(await agent.handleMessage(1, 'hello', 'm1')).toMatchObject({ reason: 'no_answer' });
  });
});

describe('memory', () => {
  it('remembers its own question', async () => {
    const { agent, requests } = agentWith(['How much was it?', 'ok']);
    await agent.handleMessage(1, 'bought coffee', 'm1');
    await agent.handleMessage(1, '85', 'm2');
    expect(historyText(requests[1])).toContain('bought coffee');
    expect(historyText(requests[1])).toContain('How much was it?');
  });

  it('only appends to the history and never changes the prompt', async () => {
    const { agent, requests } = agentWith([[coffee], 'ok', [coffee], 'ok']);
    await agent.handleMessage(1, 'coffee 85', 'm1');
    now = new Date('2026-12-02T10:40:00Z');
    await agent.handleMessage(1, 'another coffee 85', 'm2');
    for (let i = 1; i < requests.length; i++) {
      const before = requests[i - 1]!;
      const after = requests[i]!;
      const start = after.messages.slice(0, before.messages.length);
      expect(JSON.stringify(start)).toBe(JSON.stringify(before.messages));
      expect(after.system).toBe(before.system);
      expect(after.tools).toEqual(before.tools);
    }
  });

  it('keeps users apart', async () => {
    const { agent, requests } = agentWith(['ok', 'ok']);
    await agent.handleMessage(1, 'confidential', 'm1');
    await agent.handleMessage(2, 'hello', 'm2');
    expect(historyText(requests[1])).not.toContain('confidential');
  });

  it('survives a restart', async () => {
    await agentWith(['ok']).agent.handleMessage(1, 'earlier topic', 'm1');
    const restarted = agentWith(['ok']);
    await restarted.agent.handleMessage(1, 'later topic', 'm2');
    expect(historyText(restarted.requests[0])).toContain('earlier topic');
  });

  const anHourLater = async () => {
    now = new Date('2026-12-02T11:01:00Z');
  };
  it.each<[string, (agent: ExpenseAgent) => Promise<void>, Model]>([
    ['an hour of silence', anHourLater, 'claude-haiku-5-5'],
    ['/reset', (agent: ExpenseAgent) => agent.resetConversation(1), 'claude-haiku-5-5'],
    ['a change of model', async () => {}, 'claude-sonnet-5-5'],
  ])('starts again after %s', async (_, between, nextModel) => {
    const first = agentWith(['ok']);
    await first.agent.handleMessage(1, 'earlier topic', 'm1');
    await between(first.agent);
    const second = agentWith(['ok'], nextModel);
    await second.agent.handleMessage(1, 'later topic', 'm2');
    expect(historyText(second.requests[0])).not.toContain('earlier topic');
  });

  it('counts the hour from now, even if the message was sent long ago', async () => {
    const { agent, requests } = agentWith(['ok', 'ok']);
    await agent.handleMessage(1, 'earlier topic', 'm1');
    const sentAt = now;
    await anHourLater();
    await agent.handleMessage(1, 'later topic', 'm2', sentAt);
    expect(historyText(requests[1])).not.toContain('earlier topic');
  });

  it('starts again after 30 messages, not counting tool calls', async () => {
    const steps = Array.from({ length: 30 }, (): Step[] => [[coffee], 'ok']).flat();
    const { agent, requests } = agentWith([...steps, 'ok']);
    for (let i = 0; i < 31; i++) await agent.handleMessage(1, `message-${i}.`, `m${i}`);
    expect(historyText(requests.at(-2))).toContain('message-0.');
    expect(historyText(requests.at(-1))).not.toContain('message-0.');
  });

  it('handles quick messages of one user one after another', async () => {
    const { agent, requests } = agentWith(['First answer', 'Second answer']);
    const [a, b] = await Promise.all([
      agent.handleMessage(1, 'one', 'm1'),
      agent.handleMessage(1, 'two', 'm2'),
    ]);
    expect([a, b]).toMatchObject([{ text: 'First answer' }, { text: 'Second answer' }]);
    expect(historyText(requests[1])).toContain('First answer');
  });
});

it('uses the day the message was sent, not the day the bot got it', async () => {
  const { agent, requests } = agentWith([[coffee], 'ok']);
  await agent.handleMessage(1, 'coffee 85', 'm1', new Date('2026-12-01T20:00:00Z'));
  expect(historyText(requests[0])).toContain('Now: Tuesday 2026-12-01 22:00');
  expect(toolResults(requests[1]!)[0]!.content).toContain('"spent_at":"2026-12-01 22:00"');
});

it.each([
  ['add_expense', { amount: 1e-7, category: 'cafe' }],
  ['add_expense', { amount: 85, category: 'cafe', description: 'a\0b' }],
  ['add_expense', { amount: 85, category: 'cafe', spent_on: '0000-01-01' }],
  ['update_expense', { id: 1, description: 'a\0b' }],
  ['get_summary', { period: 'custom', date_from: '0026-12-01' }],
  ['list_expenses', { period: 'all', search: 'a\0' }],
])('explains to the model why %s %j is wrong', async (tool, input) => {
  const { agent, requests } = agentWith([[{ tool, input }], 'ok']);
  await agent.handleMessage(1, 'coffee', 'm1');
  expect(toolResults(requests[1]!)[0]).toMatchObject({ is_error: true });
  expect(toolResults(requests[1]!)[0]!.content).not.toContain('Internal error');
});

describe('failures', () => {
  it('says what was saved before the failure and tells the model later', async () => {
    const { agent, requests } = agentWith([[coffee], new Error('API is down'), 'ok']);
    const result = await agent.handleMessage(1, 'coffee 85', 'm1');
    expect(result).toMatchObject({ ok: false, reason: 'error', saved: [{ amount: '85.00' }] });

    await agent.handleMessage(1, 'what is recorded?', 'm2');
    expect(historyText(requests[2])).toContain('<event>The previous message failed after saving');
  });

  it.each([
    ['an error', new Error('API is down')],
    ['a refusal', { stop: 'refusal' } as Step],
  ])('leaves no half-finished turn in the history after %s', async (_, failure) => {
    const { agent, requests } = agentWith([failure, 'ok']);
    await agent.handleMessage(1, 'first message', 'm1');
    await agent.handleMessage(1, 'second message', 'm2');
    expect(requests[1]!.messages).toHaveLength(1);
  });

  it('does not record twice when Telegram delivers a message again', async () => {
    const { agent } = agentWith([[coffee], new Error('crash'), [coffee], 'ok']);
    await agent.handleMessage(1, 'coffee 85', 'm1');
    await agent.handleMessage(1, 'coffee 85', 'm1');
    expect(await count()).toBe(1);
  });
});

describe('deletion', () => {
  async function askToDelete() {
    const { agent, requests } = agentWith([
      [coffee],
      'ok',
      [{ tool: 'request_deletion', input: { id: 1 } }],
      'Please confirm with the button',
      'ok',
    ]);
    await agent.handleMessage(1, 'coffee 85', 'm1');
    const result = await agent.handleMessage(1, 'delete it', 'm2');
    if (!result.ok) throw new Error('The turn failed');
    return { agent, requests, confirmationId: result.confirmations[0]!.confirmationId };
  }

  it('waits for the button and then tells the model', async () => {
    const { agent, requests, confirmationId } = await askToDelete();
    expect(await count()).toBe(1);
    await agent.confirmDeletion(1, confirmationId);
    expect(await count()).toBe(0);
    await agent.handleMessage(1, 'is it deleted?', 'm3');
    expect(historyText(requests[4])).toContain('<event>The user confirmed: expense 1 is deleted.');
  });

  it('keeps the record when the user cancels and tells the model', async () => {
    const { agent, requests, confirmationId } = await askToDelete();
    expect(await agent.cancelDeletion(1, confirmationId)).toBe(true);
    expect(await agent.cancelDeletion(1, confirmationId)).toBe(false);
    expect(await count()).toBe(1);
    await agent.handleMessage(1, 'is it deleted?', 'm3');
    expect(historyText(requests[4])).toContain('<event>The user cancelled deleting expense 1.');
  });
});
