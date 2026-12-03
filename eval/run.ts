/**
 * Runs the cases against the real Claude API. It costs money, so it is never part of
 * the tests or CI. A stopped run continues where it ended.
 *
 *   npm run eval -- --smoke     8 cases, once
 *   npm run eval                all cases, 5 times
 */
import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { PGlite } from '@electric-sql/pglite';
import { type CreateMessage, createClaude } from '../src/agent/agent.ts';
import type { Model } from '../src/agent/pricing.ts';
import { createTestDb } from '../test/helpers.ts';
import { CASES, type EvalCase } from './cases.ts';
import { type Call, InfraError, runCase, type RunResult } from './harness.ts';
import { buildReport } from './report.ts';

const MODELS: Model[] = ['claude-haiku-5-5', 'claude-haiku-4-5'];
const SMOKE = ['A1', 'B1', 'E1', 'F2', 'G3', 'K1', 'L2', 'M2'];
const WORKERS = 4;
const ATTEMPTS = 3;

const { values: args } = parseArgs({
  options: {
    smoke: { type: 'boolean', default: false },
    reps: { type: 'string', default: '5' },
    budget: { type: 'string', default: '6' },
  },
});
const reps = args.smoke ? 1 : Number(args.reps);
const budgetUsd = Number(args.budget);
if (!Number.isInteger(reps) || reps < 1 || !(budgetUsd > 0)) {
  throw new Error('--reps must be a whole number and --budget an amount in dollars');
}
const apiKey = process.env.ANTHROPIC_API_KEY;
if (!apiKey) {
  console.error('ANTHROPIC_API_KEY is not set. Nothing was run.');
  process.exit(1);
}

/** The smoke run is part of the full run, so both share one file and one budget. */
const DIR = new URL('./results/', import.meta.url);
const FILE = new URL('runs.jsonl', DIR);
export type Line = RunResult | { infra: string; calls: Call[] };

await mkdir(DIR, { recursive: true });
const lines = await readLines();
const done = new Set(lines.flatMap((l) => ('case' in l ? [jobKey(l.case, l.model, l.rep)] : [])));
let spent = lines.flatMap((l) => l.calls).reduce((sum, c) => sum + c.costUsd, 0);

interface Job {
  test: EvalCase;
  model: Model;
  rep: number;
}

// Both models get the same case at about the same time, so a slow hour hits both.
const cases = args.smoke ? CASES.filter((c) => SMOKE.includes(c.id)) : CASES;
const jobs: Job[] = Array.from({ length: reps }, (_, i) => i + 1).flatMap((rep) =>
  cases.flatMap((test) => MODELS.map((model) => ({ test, model, rep }))),
);
const queue = jobs.filter((j) => !done.has(jobKey(j.test.id, j.model, j.rep)));
const planned = queue.length;
let finished = 0;
let stopReason = '';

// The agent logs every call. Here only the progress matters.
const say = console.log.bind(console);
console.log = () => {};
console.error = () => {};
process.stdout.write(
  `${planned} runs to do, ${done.size} already done, spent $${spent.toFixed(4)} of $${budgetUsd}\n`,
);

const claude = createClaude(apiKey);
const metered: CreateMessage = async (params, options) => {
  if (spent >= budgetUsd) throw new Error('budget');
  const response = await claude(params, options);
  return response;
};

await Promise.all(Array.from({ length: WORKERS }, worker));
say(stopReason ? `Stopped: ${stopReason}` : 'Finished.');
say(`Spent $${spent.toFixed(4)}`);
const report = buildReport((await readLines()).filter((l) => 'case' in l), await infraCount());
await writeFile(new URL('report.md', DIR), report);
say('Report: eval/results/report.md');

async function worker(): Promise<void> {
  const instance = new PGlite();
  while (!stopReason) {
    const job = queue.shift();
    if (!job) break;
    await runJob(job, instance);
  }
  await instance.close();
}

async function runJob({ test, model, rep }: Job, instance: PGlite): Promise<void> {
  for (let attempt = 1; attempt <= ATTEMPTS && !stopReason; attempt++) {
    const db = await createTestDb({ instance });
    try {
      const result = await runCase(test, model, rep, db, metered);
      await save(result);
      finished++;
      const { verdict, problems } = result.grade;
      const note = verdict === 'pass' ? '' : `: ${problems.join('; ')}`;
      say(`${finished}/${planned} $${spent.toFixed(3)} ${test.id} ${model} #${rep} ${verdict}${note}`);
      return;
    } catch (err) {
      if (!(err instanceof InfraError)) throw err;
      await save({ infra: `${test.id} ${model} #${rep}: ${err.message}`, calls: err.calls });
      const status = (err.cause as { status?: number } | undefined)?.status;
      if (err.message === 'budget') stopReason = `the budget of $${budgetUsd} is used up`;
      // A wrong key, no credits or a bad request will not fix themselves.
      else if (status && status >= 400 && status < 500 && status !== 408 && status !== 429) {
        stopReason = `the API refused the request (${status}): ${err.message}`;
      } else if (err.message.startsWith('Asked for')) stopReason = err.message;
      else await sleep(attempt * 5_000 + Math.random() * 5_000);
    }
  }
  if (!stopReason) say(`${test.id} ${model} #${rep}: no answer after ${ATTEMPTS} attempts, skipped`);
}

async function save(line: Line): Promise<void> {
  spent += line.calls.reduce((sum, c) => sum + c.costUsd, 0);
  await appendFile(FILE, `${JSON.stringify(line)}\n`);
}

async function readLines(): Promise<Line[]> {
  const text = await readFile(FILE, 'utf8').catch(() => '');
  return text
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Line);
}

async function infraCount(): Promise<number> {
  return (await readLines()).filter((l) => 'infra' in l && !l.infra.endsWith('budget')).length;
}

function jobKey(id: string, model: string, rep: number): string {
  return `${id} ${model} ${rep}`;
}
