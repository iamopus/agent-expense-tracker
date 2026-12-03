import type Anthropic from '@anthropic-ai/sdk';
import { PGlite, type Transaction } from '@electric-sql/pglite';
import type { CreateMessage } from '../src/agent/agent.ts';
import type { Db } from '../src/db/db.ts';
import { migrate } from '../src/db/migrate.ts';

let pglite: PGlite | undefined;

/**
 * Real Postgres compiled to WebAssembly, so tests need no Docker. Starting it is slow,
 * so a test file keeps one instance and each call empties it.
 */
export async function createTestDb(
  options: { migrated?: boolean; instance?: PGlite } = {},
): Promise<Db> {
  const wrap = (runner: PGlite | Transaction): Db => ({
    async query<T>(sql: string, params: unknown[] = []) {
      return (await runner.query<T>(sql, params)).rows;
    },
    async exec(sql) {
      await runner.exec(sql);
    },
    transaction: (run) =>
      runner instanceof PGlite ? runner.transaction((tx) => run(wrap(tx))) : run(wrap(runner)),
  });

  const instance = options.instance ?? (pglite ??= new PGlite());
  await instance.exec('DROP SCHEMA public CASCADE; CREATE SCHEMA public');
  const db = wrap(instance);
  if (options.migrated ?? true) await migrate(db);
  return db;
}

export type Step =
  | string
  | Error
  | { tool: string; input: unknown }[]
  | { stop: Anthropic.StopReason; content?: Anthropic.ContentBlock[] };

/** What every scripted answer uses. On Haiku 5.5 it costs $0.00032. */
const USAGE = {
  input_tokens: 1000,
  cache_creation_input_tokens: 800,
  cache_read_input_tokens: 2000,
  output_tokens: 200,
};

/** Plays the model: each call to Claude returns the next step and records the request. */
export function scriptedClaude(steps: Step[]) {
  const requests: Anthropic.MessageCreateParamsNonStreaming[] = [];
  const createMessage: CreateMessage = async (params) => {
    requests.push(structuredClone(params));
    const step = steps[requests.length - 1];
    if (step === undefined) throw new Error('The script has no more steps');
    if (step instanceof Error) throw step;
    if (typeof step === 'string') return reply('end_turn', [text(step)]);
    if (!Array.isArray(step)) return reply(step.stop, step.content ?? []);
    return reply(
      'tool_use',
      step.map(({ tool, input }, i) => toolUse(`call_${requests.length}_${i}`, tool, input)),
    );
  };
  return { createMessage, requests };
}

const text = (value: string) =>
  ({ type: 'text', text: value, citations: null }) as Anthropic.ContentBlock;

export const toolUse = (id: string, name: string, input: unknown) =>
  ({ type: 'tool_use', id, name, input }) as Anthropic.ContentBlock;

const reply = (stop_reason: Anthropic.StopReason, content: Anthropic.ContentBlock[]) =>
  ({ role: 'assistant', stop_reason, content, usage: USAGE }) as Anthropic.Message;

/** Tool results the model saw in a request, oldest first. */
export function toolResults(request: Anthropic.MessageCreateParamsNonStreaming) {
  return request.messages
    .flatMap((m) => (Array.isArray(m.content) ? m.content : []))
    .filter((block) => block.type === 'tool_result');
}
