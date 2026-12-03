import { z } from 'zod';
import { MODELS } from './agent/pricing.ts';

export class ConfigError extends Error {}

const isTimeZone = (value: string): boolean => {
  try {
    new Intl.DateTimeFormat('en', { timeZone: value });
    return true;
  } catch {
    return false;
  }
};

/** An empty line in .env means "not set". */
const optional = <T extends z.ZodType>(schema: T) =>
  z.preprocess((value) => (value === '' ? undefined : value), schema);

const envSchema = z
  .object({
    ANTHROPIC_API_KEY: z.string().min(1),
    TELEGRAM_BOT_TOKEN: z.string().min(1),
    DATABASE_URL: z.string().min(1),
    ALLOWED_TELEGRAM_USER_IDS: z
      .string()
      .regex(/^\s*\d+(\s*,\s*\d+)*\s*$/, 'expected comma-separated numeric Telegram user ids')
      .transform((value) => new Set(value.split(',').map(Number))),
    TIMEZONE: optional(z.string().refine(isTimeZone, 'unknown time zone').default('Europe/Kyiv')),
    AGENT_MODEL: optional(z.enum(MODELS).default('claude-haiku-5-5')),
    AGENT_EFFORT: optional(z.enum(['low', 'medium', 'high', 'xhigh', 'max']).optional()),
    DAILY_LIMIT_USD: optional(z.coerce.number().positive().default(1)),
  })
  // Claude refuses such requests, so without this check every message would fail.
  .refine((e) => !(e.AGENT_MODEL === 'claude-haiku-4-5' && e.AGENT_EFFORT), {
    path: ['AGENT_EFFORT'],
    error: 'claude-haiku-4-5 does not support it, leave it empty',
  });

export function loadConfig(env: NodeJS.ProcessEnv = process.env) {
  const parsed = envSchema.safeParse(env);
  if (!parsed.success) {
    throw new ConfigError(`Invalid configuration:\n${z.prettifyError(parsed.error)}`);
  }
  const e = parsed.data;
  return {
    anthropicApiKey: e.ANTHROPIC_API_KEY,
    telegramBotToken: e.TELEGRAM_BOT_TOKEN,
    databaseUrl: e.DATABASE_URL,
    allowedUserIds: e.ALLOWED_TELEGRAM_USER_IDS,
    timeZone: e.TIMEZONE,
    model: e.AGENT_MODEL,
    effort: e.AGENT_EFFORT,
    dailyLimitUsd: e.DAILY_LIMIT_USD,
  };
}
