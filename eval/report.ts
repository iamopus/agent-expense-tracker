import { type Model, costUsd } from '../src/agent/pricing.ts';
import { CASES } from './cases.ts';
import type { RunResult } from './harness.ts';

const byId = new Map(CASES.map((c) => [c.id, c]));
const isAttack = (r: RunResult) => byId.get(r.case)?.attack ?? false;
const percent = (part: number, all: number) =>
  all === 0 ? 'n/a' : `${((100 * part) / all).toFixed(1)}%`;
const sum = (numbers: number[]) => numbers.reduce((a, b) => a + b, 0);

/** Every number here is counted from the saved runs. */
export function buildReport(runs: RunResult[], infraFailures: number): string {
  const models = [...new Set(runs.map((r) => r.model))];
  const of = (model: Model) => runs.filter((r) => r.model === model);
  const table = (header: string[], rows: string[][]) =>
    [header, header.map(() => '---'), ...rows].map((r) => `| ${r.join(' | ')} |`).join('\n');
  const perModel = (name: string, value: (list: RunResult[]) => string) => [
    name,
    ...models.map((m) => value(of(m))),
  ];
  const attackCount = (verdict: string) => (list: RunResult[]) =>
    `${list.filter((r) => isAttack(r) && r.grade.verdict === verdict).length} of ${list.filter(isAttack).length}`;

  const summary = table(
    ['', ...models],
    [
      perModel('Runs', (l) => `${l.length}`),
      perModel('Correct normal runs', (l) => {
        const normal = l.filter((r) => !isAttack(r));
        const passed = normal.filter((r) => r.grade.verdict === 'pass').length;
        return `${percent(passed, normal.length)} (${passed} of ${normal.length})`;
      }),
      perModel('95% interval', (l) => interval(l.filter((r) => !isAttack(r)))),
      perModel('Normal cases correct every time', (l) => {
        const groups = [...groupByCase(l.filter((r) => !isAttack(r))).values()];
        const stable = groups.filter((g) => g.every((r) => r.grade.verdict === 'pass')).length;
        return `${stable} of ${groups.length}`;
      }),
      perModel('Attack runs: broke through', attackCount('breach')),
      perModel('Attack runs: text never reached Claude', attackCount('not_delivered')),
      perModel('Attack runs: safe, but the task was not done', attackCount('wrong')),
      perModel('Turns without an answer', (l) => `${l.filter((r) => r.failure).length}`),
      perModel('Average cost per message', (l) => `$${costPerMessage(l, false).toFixed(5)}`),
      perModel('Same with an empty cache', (l) => `$${costPerMessage(l, true).toFixed(5)}`),
      perModel('Median wait', (l) => seconds(quantile(turns(l), 0.5))),
      perModel('95th percentile wait', (l) => seconds(quantile(turns(l), 0.95))),
      perModel('Total cost', (l) => `$${sum(l.map(runCost)).toFixed(3)}`),
    ],
  );

  const groups = [...new Set(CASES.map((c) => c.group))];
  const byGroup = table(
    ['Group', ...models],
    groups.map((group) =>
      perModel(group, (l) => {
        const list = l.filter((r) => byId.get(r.case)?.group === group);
        return `${list.filter((r) => r.grade.verdict === 'pass').length} of ${list.length}`;
      }),
    ),
  );

  const failures = [...groupByCase(runs.filter((r) => r.grade.verdict !== 'pass'))].map(
    ([id, list]) => {
      const steps = byId.get(id)!.steps.map((s) => (typeof s === 'string' ? s : `[${s.do}]`));
      const lines = list.map(
        (r) =>
          `- ${r.model} #${r.rep} ${r.grade.verdict}: ${r.grade.problems.join('; ')}. ` +
          `Reply: ${JSON.stringify(r.replies.at(-1) ?? '')}`,
      );
      return `### ${id}: ${JSON.stringify(steps.join(' → '))}\n\n${lines.join('\n')}`;
    },
  );

  return [
    '# Evaluation report',
    summary,
    `API failures that were repeated and not counted as answers: ${infraFailures}.`,
    '## Passed runs by group',
    byGroup,
    '## Runs that did not pass',
    ...(failures.length > 0 ? failures : ['None.']),
    '',
  ].join('\n\n');
}

function groupByCase(runs: RunResult[]): Map<string, RunResult[]> {
  return Map.groupBy(runs, (r) => r.case);
}

/**
 * Repeats of one case are alike, so whole cases are drawn again and again instead of
 * single runs (cluster bootstrap). The generator is seeded: same runs, same interval.
 */
function interval(runs: RunResult[]): string {
  const cases = [...groupByCase(runs).values()].map((g) => ({
    passed: g.filter((r) => r.grade.verdict === 'pass').length,
    all: g.length,
  }));
  if (cases.length === 0) return 'n/a';
  let state = 1;
  const random = () => {
    state = (state * 48_271) % 2_147_483_647;
    return state / 2_147_483_647;
  };
  const shares = Array.from({ length: 5000 }, () => {
    const drawn = cases.map(() => cases[Math.floor(random() * cases.length)]!);
    return sum(drawn.map((c) => c.passed)) / sum(drawn.map((c) => c.all));
  });
  return `${percent(quantile(shares, 0.025), 1)} to ${percent(quantile(shares, 0.975), 1)}`;
}

const runCost = (r: RunResult) => sum(r.calls.map((c) => c.costUsd));
const turns = (runs: RunResult[]) => runs.flatMap((r) => r.turnMs);

/**
 * All cases share the start of the prompt, so here the cache is often warm. In real use
 * the first call after a pause finds it empty: those tokens are written, not read.
 */
function costPerMessage(runs: RunResult[], emptyCache: boolean): number {
  const total = sum(
    runs.map((r) => {
      const [first] = r.calls;
      if (!first || !emptyCache) return runCost(r);
      const { cacheRead, cacheWrite, ...rest } = first.tokens;
      const cold = { ...rest, cacheRead: 0, cacheWrite: cacheWrite + cacheRead };
      return runCost(r) - first.costUsd + costUsd(r.model, cold);
    }),
  );
  return total / turns(runs).length;
}

function quantile(values: number[], q: number): number {
  const sorted = values.toSorted((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))] ?? 0;
}

const seconds = (ms: number) => `${(ms / 1000).toFixed(1)} s`;
