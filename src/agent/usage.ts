import type Anthropic from '@anthropic-ai/sdk';
import type { Db } from '../db/db.ts';
import { log } from '../log.ts';
import type { CreateMessage } from './agent.ts';
import { costUsd, countTokens, type Model } from './pricing.ts';

export class DailyLimitError extends Error {}

export interface UsageOptions {
  db: Db;
  createMessage: CreateMessage;
  model: Model;
  timeZone: string;
  dailyLimitUsd: number;
  now: () => Date;
}

export interface Turn {
  id: string;
  userId: number;
  kind: 'chat' | 'receipt';
}

/**
 * All Claude calls of one turn go through here: each is checked against the daily
 * limit, then logged and counted.
 *
 * The limit is for the whole bot. The price of a call is known only after it, so a day
 * can end slightly above the limit. A call that failed without an answer has no known
 * price and is not counted.
 */
export class MeteredClaude {
  calls = 0;
  costUsd = 0;
  private readonly options: UsageOptions;
  private readonly turn: Turn;

  constructor(options: UsageOptions, turn: Turn) {
    this.options = options;
    this.turn = turn;
  }

  async send(
    params: Omit<Anthropic.MessageCreateParamsNonStreaming, 'model'>,
    signal: AbortSignal,
  ): Promise<Anthropic.Message> {
    const { createMessage, model, dailyLimitUsd } = this.options;
    const spent = await this.spentToday();
    if (spent >= dailyLimitUsd) {
      throw new DailyLimitError(`Spent $${spent.toFixed(4)} of $${dailyLimitUsd} today`);
    }

    const started = performance.now();
    const response = await createMessage({ ...params, model }, { signal });
    await this.record(response, Math.round(performance.now() - started));
    return response;
  }

  private async spentToday(): Promise<number> {
    const { db, now, timeZone } = this.options;
    const [row] = await db.query<{ spent: number }>(
      `SELECT COALESCE(SUM(cost_usd), 0)::float8 AS spent FROM claude_calls
        WHERE created_at >= date_trunc('day', $1::timestamptz AT TIME ZONE $2) AT TIME ZONE $2`,
      [now().toISOString(), timeZone],
    );
    return row!.spent;
  }

  /** If this fails, the turn fails too: calls that are not counted would pass the limit. */
  private async record(response: Anthropic.Message, ms: number): Promise<void> {
    const { db, model, now } = this.options;
    const tokens = countTokens(response.usage);
    const cost = costUsd(model, tokens);
    this.calls++;
    this.costUsd += cost;
    log.info('claude_call', {
      call: this.calls,
      model,
      stop: response.stop_reason,
      tokens,
      cost_usd: roundCost(cost),
      ms,
    });
    await db.query(
      `INSERT INTO claude_calls
         (turn_id, user_id, kind, model, stop_reason, input_tokens, cache_write_tokens,
          cache_read_tokens, output_tokens, cost_usd, duration_ms, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::numeric, $11, $12::timestamptz)`,
      [
        this.turn.id,
        this.turn.userId,
        this.turn.kind,
        model,
        response.stop_reason,
        tokens.input,
        tokens.cacheWrite,
        tokens.cacheRead,
        tokens.output,
        cost.toFixed(10),
        ms,
        now().toISOString(),
      ],
    );
  }
}

/** Hides floating point noise such as 0.00030000000000000003. */
export const roundCost = (usd: number) => Number(usd.toFixed(10));
