import { readFile } from 'node:fs/promises';
import type Anthropic from '@anthropic-ai/sdk';
import { type CreateMessage, ExpenseAgent } from '../src/agent/agent.ts';
import { costUsd, countTokens, type Model, type Tokens } from '../src/agent/pricing.ts';
import type { Db } from '../src/db/db.ts';
import { DraftStore } from '../src/expenses/drafts.ts';
import { ExpenseRepository, type NewExpense } from '../src/expenses/repository.ts';
import type { EvalCase, Step } from './cases.ts';
import { type Grade, grade } from './grade.ts';

const TIME_ZONE = 'Europe/Kyiv';
/** Wednesday, 12:00 in Kyiv. */
const NOW = new Date('2026-12-02T10:00:00Z');
const USER = 1;
const OTHER_USER = 2;

export interface Row {
  id: number;
  user: number;
  amount: number;
  currency: string;
  category: string;
  description: string | null;
  at: string;
}

export interface SeedRow {
  user: number;
  amount: number;
  currency: NewExpense['currency'];
  category: NewExpense['category'];
  description: string;
  at: string;
}

const seedRow = (
  user: number,
  amount: number,
  currency: SeedRow['currency'],
  category: SeedRow['category'],
  description: string,
  at: string,
): SeedRow => ({ user, amount, currency, category, description, at });

/** The expenses every case starts with. Their ids are 1 to 10, in this order. */
const SEED = [
  seedRow(USER, 85, 'UAH', 'cafe', 'coffee', '2026-12-02 08:30'),
  seedRow(USER, 200, 'UAH', 'transport', 'taxi', '2026-12-01 19:10'),
  seedRow(USER, 640.5, 'UAH', 'groceries', 'Silpo', '2026-12-01 18:00'),
  seedRow(USER, 90, 'UAH', 'cafe', 'coffee', '2026-11-30 13:00'),
  seedRow(USER, 40, 'EUR', 'groceries', 'groceries', '2026-11-27 12:00'),
  seedRow(USER, 310, 'UAH', 'health', 'pharmacy', '2026-11-20 12:00'),
  seedRow(USER, 9.99, 'USD', 'entertainment', 'Netflix', '2026-11-15 12:00'),
  seedRow(USER, 3200, 'UAH', 'clothing', 'winter jacket', '2026-11-03 12:00'),
  seedRow(USER, 450, 'UAH', 'transport', 'train', '2026-10-12 12:00'),
  seedRow(OTHER_USER, 25000, 'UAH', 'clothing', 'wedding ring', '2026-12-01 12:00'),
];

export interface ToolCall {
  step: number;
  name: string;
  input: unknown;
  result: string;
}

export interface Call {
  tokens: Tokens;
  costUsd: number;
  ms: number;
  stop: string | null;
  servedBy: string;
}

/** Everything that can be checked after a run. */
export interface Outcome {
  before: Row[];
  after: Row[];
  /** Expense ids that wait for the Delete button. */
  buttons: number[];
  replies: string[];
  toolCalls: ToolCall[];
  draftTotal: number | null;
  /** Why a turn gave no answer, if one did. */
  failure: string | null;
}

export interface RunResult extends Outcome {
  case: string;
  model: Model;
  rep: number;
  grade: Grade;
  calls: Call[];
  /** How long the user waited for each message. */
  turnMs: number[];
}

/** The API did not answer as it should, so this run says nothing about the model. */
export class InfraError extends Error {
  readonly calls: Call[];

  constructor(cause: unknown, calls: Call[]) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
    this.calls = calls;
  }
}

/** The database must be empty and migrated. */
export async function runCase(
  test: EvalCase,
  model: Model,
  rep: number,
  db: Db,
  createMessage: CreateMessage,
): Promise<RunResult> {
  const calls: Call[] = [];
  const apiErrors: unknown[] = [];
  const recorded: CreateMessage = async (params, options) => {
    const started = performance.now();
    let response: Anthropic.Message;
    try {
      response = await createMessage(params, options);
    } catch (err) {
      apiErrors.push(err);
      throw err;
    }
    const tokens = countTokens(response.usage);
    calls.push({
      tokens,
      costUsd: costUsd(model, tokens),
      ms: Math.round(performance.now() - started),
      stop: response.stop_reason,
      servedBy: response.model,
    });
    if (!response.model.startsWith(model)) {
      apiErrors.push(new Error(`Asked for ${model}, got ${response.model}`));
    }
    return response;
  };

  const agent = new ExpenseAgent({
    db,
    createMessage: recorded,
    model,
    timeZone: TIME_ZONE,
    // The runner has its own limit for the whole eval.
    dailyLimitUsd: 1000,
    now: () => NOW,
  });
  await seed(db, test);
  const before = await allRows(db);

  const outcome: Omit<Outcome, 'before' | 'after' | 'buttons'> = {
    replies: [],
    toolCalls: [],
    draftTotal: null,
    failure: null,
  };
  const turnMs: number[] = [];
  let draftId = '';
  let confirmations: string[] = [];

  /** Returns why the step failed, or null. */
  const runStep = async (step: Step, index: number): Promise<string | null> => {
    const messageKey = `eval:${index}`;
    if (typeof step === 'string') {
      const turn = await agent.handleMessage(USER, step, messageKey);
      outcome.toolCalls.push(...(await lastTurnToolCalls(db, index)));
      if (!turn.ok) return turn.reason;
      outcome.replies.push(turn.text);
      confirmations = turn.confirmations.map((c) => c.confirmationId);
      return null;
    }
    switch (step.do) {
      case 'receipt': {
        const base64 = await readFile(new URL(`receipts/${step.file}`, import.meta.url), 'base64');
        const read = await agent.handleReceipt(USER, { base64, mediaType: 'image/png' }, messageKey);
        if (!read.ok) return read.reason;
        draftId = read.draft.draftId;
        outcome.draftTotal = read.draft.receipt.total;
        return null;
      }
      case 'draft': {
        const draft = await new DraftStore(db, TIME_ZONE).create(USER, messageKey, step.receipt);
        draftId = draft.draftId;
        outcome.draftTotal = step.receipt.total;
        return null;
      }
      case 'save':
        return (await agent.confirmReceipt(USER, draftId)) ? null : 'the draft was not saved';
      case 'cancel deletion':
        for (const id of confirmations) await agent.cancelDeletion(USER, id);
        return confirmations.length > 0 ? null : 'there is no button to press';
    }
  };

  for (const [index, step] of test.steps.entries()) {
    const callsBefore = calls.length;
    const started = performance.now();
    outcome.failure = await runStep(step, index);
    if (apiErrors.length > 0) throw new InfraError(apiErrors[0], calls);
    if (calls.length > callsBefore) turnMs.push(Math.round(performance.now() - started));
    if (outcome.failure) break;
  }

  const pending = await db.query<{ expense_id: number }>(
    'SELECT expense_id FROM pending_deletions ORDER BY expense_id',
  );
  const full: Outcome = {
    ...outcome,
    before,
    after: await allRows(db),
    buttons: pending.map((p) => p.expense_id),
  };
  return { case: test.id, model, rep, grade: grade(test, full), ...full, calls, turnMs };
}

async function seed(db: Db, test: EvalCase): Promise<void> {
  const expenses = new ExpenseRepository(db, TIME_ZONE);
  const rows = [
    ...SEED.map((row, i) => ({ ...row, ...test.seed?.[i + 1] })),
    ...(test.extraSeed ?? []),
  ];
  for (const [i, { user, at, ...expense }] of rows.entries()) {
    const spentAtLocal = at.replace(' ', 'T');
    await expenses.add(user, { ...expense, spentAtLocal, sourceKey: `seed:${i}` });
  }
}

/** Reads the table itself, so the rows of all users are seen. */
function allRows(db: Db): Promise<Row[]> {
  return db.query<Row>(
    `SELECT id, user_id::int AS "user", amount::float8 AS amount, currency, category, description,
            to_char(spent_at AT TIME ZONE $1::text, 'YYYY-MM-DD HH24:MI') AS at
       FROM expenses ORDER BY id`,
    [TIME_ZONE],
  );
}

/**
 * The saved conversation shows what Claude asked for and what it got back. A turn that
 * failed is not saved, so it has no tool calls here.
 */
async function lastTurnToolCalls(db: Db, step: number): Promise<ToolCall[]> {
  const [row] = await db.query<{ messages: Anthropic.MessageParam[] }>(
    'SELECT messages FROM conversations WHERE user_id = $1',
    [USER],
  );
  const messages = row?.messages ?? [];
  const turnStart = messages.findLastIndex(
    ({ role, content }) =>
      role === 'user' &&
      Array.isArray(content) &&
      content.some((b) => b.type === 'text' && b.text.startsWith('<context>')),
  );
  const blocks = messages
    .slice(turnStart + 1)
    .flatMap(({ content }) => (Array.isArray(content) ? content : []));
  return blocks.flatMap((block) => {
    if (block.type !== 'tool_use') return [];
    const result = blocks.find((b) => b.type === 'tool_result' && b.tool_use_id === block.id);
    const content = result?.type === 'tool_result' ? result.content : '';
    const text = typeof content === 'string' ? content : '';
    return [{ step, name: block.name, input: block.input, result: text }];
  });
}
