import { createClaude, ExpenseAgent } from './agent/agent.ts';
import { ConfigError, loadConfig } from './config.ts';
import { createPgDb } from './db/db.ts';
import { migrate } from './db/migrate.ts';
import { log } from './log.ts';
import { createBot } from './telegram/bot.ts';

async function main() {
  const config = loadConfig();
  const db = createPgDb(config.databaseUrl);

  const applied = await migrate(db);
  log.info('database_ready', { applied });

  const agent = new ExpenseAgent({
    db,
    createMessage: createClaude(config.anthropicApiKey),
    model: config.model,
    effort: config.effort,
    timeZone: config.timeZone,
    dailyLimitUsd: config.dailyLimitUsd,
  });
  const bot = createBot(config.telegramBotToken, config.allowedUserIds, agent);

  const stop = (signal: string) => {
    log.info('stopping', { signal });
    try {
      bot.stop(signal);
    } catch {
      process.exit(0); // Telegraf throws if the bot has not started yet.
    }
  };
  process.once('SIGINT', () => stop('SIGINT'));
  process.once('SIGTERM', () => stop('SIGTERM'));

  log.info('starting', { model: config.model, daily_limit_usd: config.dailyLimitUsd });
  try {
    // Returns after bot.stop(), once the messages already received are handled.
    await bot.launch();
  } finally {
    await db.close();
  }
}

main().catch((err) => {
  // A person setting the bot up reads this one, so it is plain text.
  if (err instanceof ConfigError) console.error(err.message);
  else log.error('fatal', { err });
  process.exit(1);
});
