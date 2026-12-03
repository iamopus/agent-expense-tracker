import type Anthropic from '@anthropic-ai/sdk';
import { z } from 'zod';
import { isCalendarDate, localTime, PERIODS, resolvePeriod } from '../expenses/dates.ts';
import {
  CATEGORIES,
  CURRENCIES,
  type Expense,
  type ExpenseRepository,
} from '../expenses/repository.ts';

/** A mistake the model can fix itself. Its text is shown to the model. */
export class ToolInputError extends Error {}

export interface Confirmation {
  confirmationId: string;
  expense: Expense;
}

/** Lives for one user message. */
export interface TurnContext {
  userId: number;
  /** Identifies the Telegram message, so that its expenses are never recorded twice. */
  messageKey: string;
  now: Date;
  timeZone: string;
  expenses: ExpenseRepository;
  addCalls: number;
  saved: Expense[];
  confirmations: Confirmation[];
}

const calendarDate = z.string().refine(isCalendarDate, 'must be a real date, YYYY-MM-DD');
export const amountSchema = z
  .number()
  .min(0.01)
  .max(9_999_999_999)
  .refine((n) => Math.abs(n * 100 - Math.round(n * 100)) < 1e-4, 'at most 2 decimal places');
const textOf = (maxLength: number) =>
  z
    .string()
    .max(maxLength)
    .refine((s) => !s.includes('\0'), 'must not contain a null character');
const spentOn = calendarDate.describe('Local date, YYYY-MM-DD. Cannot be in the future.');
const spentTime = z
  .string()
  .refine((s) => /^([01]\d|2[0-3]):[0-5]\d$/.test(s), 'must be HH:MM')
  .describe('Local time, HH:MM. Only if the user said it.');

const filter = {
  period: z
    .enum(PERIODS)
    .describe('Weeks start on Monday. "custom" uses date_from and date_to, both inclusive.'),
  date_from: calendarDate.optional().describe('YYYY-MM-DD, only for period "custom".'),
  date_to: calendarDate.optional().describe('YYYY-MM-DD, only for period "custom".'),
  category: z.enum(CATEGORIES).optional(),
  currency: z.enum(CURRENCIES).optional(),
  search: textOf(100).min(1).optional().describe('Text to find in the description.'),
};

interface Tool<S extends z.ZodType = z.ZodType> {
  name: string;
  description: string;
  schema: S;
  run(input: z.infer<S>, ctx: TurnContext): Promise<unknown>;
}

const tool = <S extends z.ZodType>(definition: Tool<S>): Tool => definition as unknown as Tool;

function toFilter(input: z.infer<z.ZodObject<typeof filter>>, ctx: TurnContext) {
  if (input.period !== 'custom' && (input.date_from || input.date_to)) {
    throw new ToolInputError('date_from and date_to need period "custom"');
  }
  if (input.period === 'custom' && !input.date_from && !input.date_to) {
    throw new ToolInputError('period "custom" needs date_from or date_to');
  }
  if (input.date_from && input.date_to && input.date_from > input.date_to) {
    throw new ToolInputError('date_from is after date_to');
  }
  const today = localTime(ctx.now, ctx.timeZone).slice(0, 10);
  return {
    range: resolvePeriod(input.period, today, { from: input.date_from, to: input.date_to }),
    category: input.category,
    currency: input.currency,
    search: input.search,
  };
}

/** Today without a time means "now". Another day without a time means noon. */
function toSpentAt(ctx: TurnContext, day?: string, time?: string): string {
  const now = localTime(ctx.now, ctx.timeZone);
  const today = now.slice(0, 10);
  const date = day ?? today;
  const spentAt = !time && date === today ? now : `${date}T${time ?? '12:00'}`;
  if (spentAt > now) throw new ToolInputError(`${spentAt} is in the future, now is ${now}`);
  return spentAt;
}

/** The first version of the bot saved any text here. Such records need a valid value first. */
function requireSupported(field: string, allowed: readonly string[], value: string): void {
  if (allowed.includes(value)) return;
  throw new ToolInputError(`This record has unsupported ${field} "${value}", set ${field} too`);
}

const TOOLS: Tool[] = [
  tool({
    name: 'add_expense',
    description:
      'Record one expense the user reports. For several expenses in one message, call it once for each.',
    schema: z.strictObject({
      amount: amountSchema.describe('Positive, at most 2 decimal places.'),
      category: z.enum(CATEGORIES).describe('Use "other" if nothing fits.'),
      currency: z.enum(CURRENCIES).default('UAH'),
      description: textOf(500).optional().describe('What was bought.'),
      spent_on: spentOn.optional().describe('Local date, YYYY-MM-DD. Defaults to today.'),
      spent_time: spentTime.optional(),
    }),
    async run(input, ctx) {
      const spentAtLocal = toSpentAt(ctx, input.spent_on, input.spent_time);
      const expense = await ctx.expenses.add(ctx.userId, {
        ...input,
        spentAtLocal,
        sourceKey: `${ctx.messageKey}:${ctx.addCalls++}`,
      });
      ctx.saved.push(expense);
      return expense;
    },
  }),
  tool({
    name: 'update_expense',
    description:
      'Change fields of a recorded expense. Fields you leave out stay the same. Find the id first.',
    schema: z.strictObject({
      id: z.int().positive().max(2_147_483_647),
      amount: amountSchema.optional(),
      category: z.enum(CATEGORIES).optional(),
      currency: z.enum(CURRENCIES).optional(),
      description: textOf(500).optional(),
      spent_on: spentOn.optional(),
      spent_time: spentTime.optional(),
    }),
    async run({ id, spent_on, spent_time, ...changes }, ctx) {
      if (!spent_on && !spent_time && Object.keys(changes).length === 0) {
        throw new ToolInputError('nothing to change');
      }
      const current = await ctx.expenses.get(ctx.userId, id);
      if (!current) throw new ToolInputError(`Expense ${id} not found`);
      requireSupported('category', CATEGORIES, changes.category ?? current.category);
      requireSupported('currency', CURRENCIES, changes.currency ?? current.currency);

      // Changing only the day keeps the time of the record, and the other way round.
      const [day, time] = current.spent_at.split(' ') as [string, string];
      const isStillAhead = `${spent_on}T${time}` > localTime(ctx.now, ctx.timeZone);
      const spentAtLocal =
        spent_on || spent_time
          ? toSpentAt(ctx, spent_on ?? day, spent_time ?? (isStillAhead ? undefined : time))
          : undefined;
      const expense = await ctx.expenses.update(ctx.userId, id, { ...changes, spentAtLocal });
      if (!expense) throw new ToolInputError(`Expense ${id} not found`);
      ctx.saved.push(expense);
      return expense;
    },
  }),
  tool({
    name: 'request_deletion',
    description:
      'Ask the user to confirm deleting one expense. This does NOT delete it: the user gets buttons. Find the id first.',
    schema: z.strictObject({ id: z.int().positive().max(2_147_483_647) }),
    async run({ id }, ctx) {
      if (ctx.confirmations.some((c) => c.expense.id === id)) {
        throw new ToolInputError(`Already asked to confirm deleting expense ${id}`);
      }
      const request = await ctx.expenses.requestDeletion(ctx.userId, id);
      if (!request) throw new ToolInputError(`Expense ${id} not found`);
      ctx.confirmations.push(request);
      return { status: 'waiting_for_user_confirmation', expense: request.expense };
    },
  }),
  tool({
    name: 'list_expenses',
    description:
      'Show single expenses, newest first, with their ids. Never add up this list: use get_summary for totals.',
    schema: z.strictObject({
      ...filter,
      limit: z.int().min(1).max(50).default(10),
    }),
    async run({ limit, ...input }, ctx) {
      const { expenses, totalCount } = await ctx.expenses.list(
        ctx.userId,
        toFilter(input, ctx),
        limit,
      );
      return { expenses, total_count: totalCount, has_more: totalCount > expenses.length };
    },
  }),
  tool({
    name: 'get_summary',
    description:
      'Exact totals for a period. Currencies are always separate: never add them together.',
    schema: z.strictObject({
      ...filter,
      group_by: z.enum(['category', 'day', 'month', 'none']).default('category'),
    }),
    async run({ group_by, ...input }, ctx) {
      const where = toFilter(input, ctx);
      const currencies = await ctx.expenses.summarize(ctx.userId, where, group_by);
      return { range: where.range, group_by, currencies };
    },
  }),
];

const byName = new Map(TOOLS.map((t) => [t.name, t]));

export const toolDefinitions: Anthropic.Tool[] = TOOLS.map(({ name, description, schema }) => {
  const { $schema: _, ...inputSchema } = z.toJSONSchema(schema, { io: 'input' });
  return { name, description, input_schema: inputSchema as Anthropic.Tool.InputSchema };
});

/** The model's input is untrusted: it is checked here before anything runs. */
export async function runTool(name: string, input: unknown, ctx: TurnContext): Promise<unknown> {
  const found = byName.get(name);
  if (!found) throw new ToolInputError(`Unknown tool: ${name}`);
  const parsed = found.schema.safeParse(input);
  if (!parsed.success) throw new ToolInputError(z.prettifyError(parsed.error));
  return found.run(parsed.data, ctx);
}
