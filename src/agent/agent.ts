import { createHash, randomUUID } from 'node:crypto';
import Anthropic from '@anthropic-ai/sdk';
import type { Db } from '../db/db.ts';
import { type Draft, DraftStore } from '../expenses/drafts.ts';
import { type Expense, ExpenseRepository } from '../expenses/repository.ts';
import { log, withLogFields } from '../log.ts';
import { ConversationStore } from './conversations.ts';
import type { Model } from './pricing.ts';
import { contextBlock, SYSTEM_PROMPT } from './prompt.ts';
import {
  parseReceipt,
  RECEIPT_FORMAT,
  RECEIPT_PROMPT,
  type ReceiptFailure,
  receiptMessage,
  type ReceiptPhoto,
} from './receipt.ts';
import {
  type Confirmation,
  runTool,
  toolDefinitions,
  ToolInputError,
  type TurnContext,
} from './tools.ts';
import {
  DailyLimitError,
  MeteredClaude,
  roundCost,
  type Turn,
  type UsageOptions,
} from './usage.ts';

const MAX_TOKENS = 8192;
const MAX_MODEL_CALLS = 8;
const TURN_TIMEOUT_MS = 90_000;

export type TurnResult =
  | { ok: true; text: string; confirmations: Confirmation[] }
  | {
      ok: false;
      reason: 'refused' | 'too_long' | 'no_answer' | 'limit' | 'error';
      /** Expenses changed before the failure. They stay in the database. */
      saved: Expense[];
    };

export type ReceiptResult = { ok: true; draft: Draft } | { ok: false; reason: ReceiptFailure };

/** The only Claude call the agent makes. Tests replace it with a script. */
export type CreateMessage = (
  params: Anthropic.MessageCreateParamsNonStreaming,
  options: { signal: AbortSignal },
) => Promise<Anthropic.Message>;

export interface AgentOptions {
  db: Db;
  createMessage: CreateMessage;
  model: Model;
  effort?: 'low' | 'medium' | 'high' | 'xhigh' | 'max' | undefined;
  timeZone: string;
  /** For all users together, per day in this time zone. */
  dailyLimitUsd: number;
  now?: () => Date;
}

export class ExpenseAgent {
  private readonly options: AgentOptions;
  private readonly expenses: ExpenseRepository;
  private readonly drafts: DraftStore;
  private readonly conversations: ConversationStore;
  private readonly usage: UsageOptions;
  private readonly now: () => Date;
  private readonly queues = new Map<number, Promise<unknown>>();

  constructor(options: AgentOptions) {
    this.options = options;
    this.now = options.now ?? (() => new Date());
    this.usage = { ...options, now: this.now };
    this.expenses = new ExpenseRepository(options.db, options.timeZone);
    this.drafts = new DraftStore(options.db, options.timeZone);
    const prefix = JSON.stringify([options.model, SYSTEM_PROMPT, toolDefinitions]);
    const fingerprint = createHash('sha256').update(prefix).digest('hex').slice(0, 16);
    this.conversations = new ConversationStore(options.db, fingerprint);
  }

  /** `sentAt` decides what "today" is: after a pause the bot gets messages of the day before. */
  handleMessage(
    userId: number,
    text: string,
    messageKey: string,
    sentAt = this.now(),
  ): Promise<TurnResult> {
    return this.inTurn('chat', userId, (claude) =>
      this.runTurn(claude, userId, text, messageKey, sentAt),
    );
  }

  confirmDeletion(userId: number, confirmationId: string): Promise<Expense | null> {
    return this.inOrder(userId, async () => {
      const deleted = await this.expenses.confirmDeletion(userId, confirmationId);
      log.info('button', { user: userId, button: 'delete', worked: deleted !== null });
      if (deleted) await this.note(userId, `The user confirmed: expense ${deleted.id} is deleted.`);
      return deleted;
    });
  }

  cancelDeletion(userId: number, confirmationId: string): Promise<boolean> {
    return this.inOrder(userId, async () => {
      const id = await this.expenses.cancelDeletion(userId, confirmationId);
      log.info('button', { user: userId, button: 'keep', worked: id !== null });
      if (id === null) return false;
      await this.note(userId, `The user cancelled deleting expense ${id}. It is kept.`);
      return true;
    });
  }

  /** Reads the photo into a draft. Nothing is recorded until the user confirms it. */
  handleReceipt(
    userId: number,
    photo: ReceiptPhoto,
    messageKey: string,
    sentAt = this.now(),
  ): Promise<ReceiptResult> {
    return this.inTurn('receipt', userId, async (claude) => {
      try {
        return await this.readReceipt(claude, userId, photo, messageKey, sentAt);
      } catch (err) {
        return { ok: false, reason: failureReason(err) };
      }
    });
  }

  confirmReceipt(userId: number, draftId: string): Promise<Expense[] | null> {
    return this.inOrder(userId, async () => {
      const saved = await this.drafts.confirm(userId, draftId);
      log.info('button', { user: userId, button: 'save', worked: saved !== null });
      if (saved) {
        // No text from the photo here: it must not reach the model as an event.
        const list = saved.map((e) => `${e.id} (${e.amount} ${e.currency}, ${e.category})`);
        await this.note(userId, `The user saved the receipt as expenses: ${list.join('; ')}.`);
      }
      return saved;
    });
  }

  cancelReceipt(userId: number, draftId: string): Promise<boolean> {
    return this.inOrder(userId, async () => {
      const cancelled = await this.drafts.cancel(userId, draftId);
      log.info('button', { user: userId, button: 'drop', worked: cancelled });
      if (cancelled) await this.note(userId, 'The user cancelled the receipt. Nothing was saved.');
      return cancelled;
    });
  }

  resetConversation(userId: number): Promise<void> {
    return this.inOrder(userId, () => this.conversations.reset(userId));
  }

  private async runTurn(
    claude: MeteredClaude,
    userId: number,
    text: string,
    messageKey: string,
    sentAt: Date,
  ): Promise<TurnResult> {
    const ctx: TurnContext = {
      userId,
      messageKey,
      now: sentAt,
      timeZone: this.options.timeZone,
      expenses: this.expenses,
      addCalls: 0,
      saved: [],
      confirmations: [],
    };

    let result: TurnResult;
    try {
      const messages = await this.conversations.load(userId, this.now());
      messages.push({
        role: 'user',
        content: [
          { type: 'text', text: contextBlock(sentAt, this.options.timeZone) },
          { type: 'text', text },
        ],
      });
      result = await this.loop(claude, messages, ctx);
      if (result.ok) await this.conversations.save(userId, messages, this.now());
    } catch (err) {
      result = { ok: false, reason: failureReason(err), saved: ctx.saved };
    }

    // A failed turn leaves no history, but the model must know what it already saved.
    if (!result.ok && ctx.saved.length > 0) {
      const saved = JSON.stringify(ctx.saved);
      await this.note(userId, `The previous message failed after saving these expenses: ${saved}`);
    }
    return result;
  }

  private async readReceipt(
    claude: MeteredClaude,
    userId: number,
    photo: ReceiptPhoto,
    messageKey: string,
    sentAt: Date,
  ): Promise<ReceiptResult> {
    const existing = await this.drafts.find(userId, messageKey);
    if (existing) return { ok: true, draft: existing };

    const { effort, timeZone } = this.options;
    const response = await claude.send(
      {
        max_tokens: MAX_TOKENS,
        system: RECEIPT_PROMPT,
        messages: [receiptMessage(photo)],
        output_config: { format: RECEIPT_FORMAT, ...(effort && { effort }) },
      },
      AbortSignal.timeout(TURN_TIMEOUT_MS),
    );
    const receipt = parseReceipt(response, sentAt, timeZone);
    if (typeof receipt === 'string') return { ok: false, reason: receipt };

    const draft = await this.drafts.create(userId, messageKey, receipt);
    const total = `${receipt.total.toFixed(2)} ${receipt.currency}`;
    await this.note(userId, `The user sent a receipt for ${total}. It waits for their button.`);
    return { ok: true, draft };
  }

  private async loop(
    claude: MeteredClaude,
    messages: Anthropic.MessageParam[],
    ctx: TurnContext,
  ): Promise<TurnResult> {
    const { effort } = this.options;
    const signal = AbortSignal.timeout(TURN_TIMEOUT_MS);

    for (let call = 1; call <= MAX_MODEL_CALLS; call++) {
      const response = await claude.send(
        {
          max_tokens: MAX_TOKENS,
          system: SYSTEM_PROMPT,
          tools: toolDefinitions,
          messages,
          cache_control: { type: 'ephemeral' },
          // The last call may not use tools, so the user always gets an answer.
          ...(call === MAX_MODEL_CALLS && { tool_choice: { type: 'none' } }),
          ...(effort && { output_config: { effort } }),
        },
        signal,
      );
      messages.push({ role: 'assistant', content: response.content });

      // Both cut the answer off, so its tool calls may be incomplete and must not run.
      if (response.stop_reason === 'refusal') {
        return { ok: false, reason: 'refused', saved: ctx.saved };
      }
      if (response.stop_reason === 'max_tokens') {
        return { ok: false, reason: 'too_long', saved: ctx.saved };
      }

      if (response.stop_reason !== 'tool_use') {
        const text = response.content
          .flatMap((block) => (block.type === 'text' ? [block.text] : []))
          .join('\n')
          .trim();
        return text
          ? { ok: true, text, confirmations: ctx.confirmations }
          : { ok: false, reason: 'no_answer', saved: ctx.saved };
      }

      // One after another: the order decides the keys that prevent double records.
      const results: Anthropic.ToolResultBlockParam[] = [];
      for (const block of response.content) {
        if (block.type === 'tool_use') results.push(await callTool(block, ctx));
      }
      messages.push({ role: 'user', content: results });
    }
    return { ok: false, reason: 'no_answer', saved: ctx.saved };
  }

  /** The note is a nicety: failing to write it must not undo a finished action. */
  private async note(userId: number, event: string): Promise<void> {
    await this.conversations
      .addEvent(userId, event, this.now())
      .catch((err) => log.error('event_not_saved', { user: userId, err }));
  }

  private inTurn<R extends TurnResult | ReceiptResult>(
    kind: Turn['kind'],
    userId: number,
    run: (claude: MeteredClaude) => Promise<R>,
  ): Promise<R> {
    const turn = { id: randomUUID(), kind, userId };
    const work = async () => {
      const started = performance.now();
      const claude = new MeteredClaude(this.usage, turn);
      const result = await run(claude);
      log.info('turn_done', {
        result: result.ok ? 'ok' : result.reason,
        calls: claude.calls,
        cost_usd: roundCost(claude.costUsd),
        ms: Math.round(performance.now() - started),
      });
      return result;
    };
    const fields = { turn: turn.id, kind, user: userId };
    return this.inOrder(userId, () => withLogFields(fields, work));
  }

  /** Runs tasks of one user one at a time, so two quick messages do not mix. */
  private inOrder<T>(userId: number, task: () => Promise<T>): Promise<T> {
    const run = (this.queues.get(userId) ?? Promise.resolve()).then(task, task);
    const settled = run.catch(() => {});
    this.queues.set(userId, settled);
    void settled.then(() => {
      if (this.queues.get(userId) === settled) this.queues.delete(userId);
    });
    return run;
  }
}

async function callTool(
  block: Anthropic.ToolUseBlock,
  ctx: TurnContext,
): Promise<Anthropic.ToolResultBlockParam> {
  const reply = { type: 'tool_result', tool_use_id: block.id } as const;
  const started = performance.now();
  const logCall = (result: 'ok' | 'rejected' | 'failed') => {
    const ms = Math.round(performance.now() - started);
    log.info('tool_call', { tool: block.name, result, ms });
  };
  try {
    const output = await runTool(block.name, block.input, ctx);
    logCall('ok');
    return { ...reply, content: JSON.stringify(output) };
  } catch (err) {
    if (err instanceof ToolInputError) {
      logCall('rejected');
      return { ...reply, content: err.message, is_error: true };
    }
    logCall('failed');
    log.error('tool_failed', { tool: block.name, err });
    // Database errors can hold internal details, so the model gets a plain text instead.
    return { ...reply, content: 'Internal error, not done', is_error: true };
  }
}

function failureReason(err: unknown): 'limit' | 'error' {
  if (err instanceof DailyLimitError) {
    log.warn('daily_limit_reached', { message: err.message });
    return 'limit';
  }
  log.error('turn_failed', { err });
  return 'error';
}

export function createClaude(apiKey: string): CreateMessage {
  const client = new Anthropic({ apiKey, timeout: 45_000, maxRetries: 2 });
  return (params, options) => client.messages.create(params, options);
}
