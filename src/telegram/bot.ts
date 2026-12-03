import { type Context, Markup, Telegraf } from 'telegraf';
import type { ExpenseAgent, TurnResult } from '../agent/agent.ts';
import type { ReceiptFailure, ReceiptPhoto } from '../agent/receipt.ts';
import type { Receipt } from '../expenses/drafts.ts';
import type { Expense } from '../expenses/repository.ts';
import { log } from '../log.ts';
import { splitMessage, toTelegramHtml } from './format.ts';

const HELP = `Hi! I keep track of your expenses. Just write in plain words:

• "coffee 85 and taxi 200"
• "spent 40 euros on groceries yesterday"
• "how much did I spend on food this month"
• "change the taxi to 250"
• "delete the last one"
• or send a photo of a receipt

/reset starts a new conversation. Your records stay.`;

const LIMIT = 'The daily limit for Claude is used up. Please try again tomorrow.';

const FAILURES: Record<Extract<TurnResult, { ok: false }>['reason'], string> = {
  refused: 'I cannot answer this message. Please try other words.',
  too_long: 'The answer is too long. Please ask for less, for example one month.',
  no_answer: 'I could not answer. Please try other words.',
  limit: LIMIT,
  error: 'The service is not responding. Please try again later.',
};

const RECEIPT_FAILURES: Record<ReceiptFailure, string> = {
  not_receipt: 'I see no receipt here. Send a photo of a receipt or describe the expense in words.',
  unreadable: 'I cannot read the total. Take the photo closer and in good light.',
  currency: 'I only support hryvnias, dollars and euros. Please describe the expense in words.',
  refused: 'I cannot process this photo. Please describe the expense in words.',
  limit: LIMIT,
  error: 'I could not read the receipt. Try again later or describe the expense in words.',
};

const RECEIPT_WARNINGS: Record<Receipt['warnings'][number], string> = {
  no_date: 'No date found, using today.',
  no_currency: 'No currency found, using hryvnias.',
  not_split: 'Could not split it exactly by category, so it is one sum.',
};

/** Kept below 5 MB after base64, which adds a third to the size. */
const MAX_PHOTO_BYTES = 3_500_000;
const IMAGE_TYPES = ['image/jpeg', 'image/png', 'image/webp'] as const;

interface PhotoFile {
  id: string;
  size: number | undefined;
  mediaType: ReceiptPhoto['mediaType'];
}

export function describeReceipt(r: Receipt): string {
  const money = (amount: number) => `${amount.toFixed(2)} ${r.currency}`;
  const what = (i: Receipt['items'][number]) =>
    [i.category, i.description].filter(Boolean).join(', ');
  return [
    `🧾 ${r.merchant ?? 'Receipt'} · ${r.spentAtLocal.replace('T', ' ')}`,
    ...r.items.map((i) => `• ${what(i)}: ${money(i.amount)}`),
    `Total: ${money(r.total)}`,
    ...r.warnings.map((w) => `⚠️ ${RECEIPT_WARNINGS[w]}`),
  ].join('\n');
}

export function describeExpense(e: Expense): string {
  const what = e.description ? `${e.category}, ${e.description}` : e.category;
  return `#${e.id} · ${e.amount} ${e.currency} · ${what} · ${e.spent_at}`;
}

export function describeFailure(result: Extract<TurnResult, { ok: false }>): string {
  if (result.saved.length === 0) return `⚠️ ${FAILURES[result.reason]}`;
  // Without this the user would send the message again and record everything twice.
  const saved = result.saved.map((e) => `• ${describeExpense(e)}`).join('\n');
  return `⚠️ I could not answer, but this is already saved:\n${saved}\n\nNo need to send it again.`;
}

export function createBot(token: string, allowedUserIds: Set<number>, agent: ExpenseAgent) {
  // The agent has its own time limit. Telegraf's limit would not stop the work, only hide it.
  const bot = new Telegraf(token, { handlerTimeout: Infinity });

  bot.catch(async (err, ctx) => {
    log.error('update_failed', { update: ctx.update.update_id, err });
    // A button is safe to press twice. A message may be saved already, only the answer got lost.
    const answer = ctx.callbackQuery
      ? ctx.answerCbQuery('That did not work. Please press again.')
      : ctx.reply('⚠️ Something went wrong. Before you send it again, ask me what is recorded.');
    await answer.catch(() => {});
  });

  bot.use(async (ctx, next) => {
    if (ctx.from && allowedUserIds.has(ctx.from.id) && ctx.chat?.type === 'private') return next();
    log.warn('update_ignored', { user: ctx.from?.id, chat: ctx.chat?.type });
  });

  bot.start((ctx) => ctx.reply(HELP));
  bot.help((ctx) => ctx.reply(HELP));
  bot.command('reset', async (ctx) => {
    await agent.resetConversation(ctx.from.id);
    await ctx.reply('Started a new conversation. Your records are still here.');
  });

  bot.on('text', async (ctx) => {
    const stopTyping = showTyping(ctx);
    try {
      const messageKey = `${ctx.chat.id}:${ctx.message.message_id}`;
      const result = await agent.handleMessage(
        ctx.from.id,
        ctx.message.text,
        messageKey,
        sentAt(ctx.message),
      );
      if (!result.ok) {
        await sendText(ctx, describeFailure(result));
        return;
      }
      await sendText(ctx, result.text);
      for (const { confirmationId, expense } of result.confirmations) {
        await ctx.reply(
          `Delete this expense?\n${describeExpense(expense)}`,
          Markup.inlineKeyboard([
            Markup.button.callback('Delete', `delete:${confirmationId}`),
            Markup.button.callback('Cancel', `keep:${confirmationId}`),
          ]),
        );
      }
    } finally {
      stopTyping();
    }
  });

  bot.action(/^delete:([0-9a-f-]{36})$/, async (ctx) => {
    const deleted = await agent.confirmDeletion(ctx.from.id, ctx.match[1]!);
    await finishButtons(ctx, deleted && `🗑 Deleted: ${describeExpense(deleted)}`);
  });

  bot.action(/^keep:([0-9a-f-]{36})$/, async (ctx) => {
    const cancelled = await agent.cancelDeletion(ctx.from.id, ctx.match[1]!);
    await finishButtons(ctx, cancelled ? 'Cancelled, the expense is kept.' : null);
  });

  const handleReceipt = async (ctx: Context, file: PhotoFile, caption: string | undefined) => {
    const stopTyping = showTyping(ctx);
    try {
      if ((file.size ?? 0) > MAX_PHOTO_BYTES) {
        await ctx.reply('The file is too big. Send the receipt as a normal photo.');
        return;
      }
      const photo = await downloadPhoto(ctx, file, caption);
      if (!photo) {
        await ctx.reply('I could not download the photo. Please send it again.');
        return;
      }
      const messageKey = `${ctx.chat!.id}:${ctx.message!.message_id}`;
      const result = await agent.handleReceipt(
        ctx.from!.id,
        photo,
        messageKey,
        sentAt(ctx.message!),
      );
      if (!result.ok) {
        await ctx.reply(`⚠️ ${RECEIPT_FAILURES[result.reason]}`);
        return;
      }
      const { draftId, receipt } = result.draft;
      await ctx.reply(
        describeReceipt(receipt),
        Markup.inlineKeyboard([
          Markup.button.callback('Save', `save:${draftId}`),
          Markup.button.callback('Cancel', `drop:${draftId}`),
        ]),
      );
    } finally {
      stopTyping();
    }
  };

  bot.on('photo', (ctx) => {
    // Telegram sends several sizes, the largest comes last.
    const { file_id, file_size } = ctx.message.photo.at(-1)!;
    const file: PhotoFile = { id: file_id, size: file_size, mediaType: 'image/jpeg' };
    return handleReceipt(ctx, file, ctx.message.caption);
  });

  bot.on('document', (ctx, next) => {
    const { file_id, file_size, mime_type } = ctx.message.document;
    const mediaType = IMAGE_TYPES.find((type) => type === mime_type);
    if (!mediaType) return next();
    return handleReceipt(ctx, { id: file_id, size: file_size, mediaType }, ctx.message.caption);
  });

  bot.action(/^save:([0-9a-f-]{36})$/, async (ctx) => {
    const saved = await agent.confirmReceipt(ctx.from.id, ctx.match[1]!);
    const list = saved?.map((e) => `• ${describeExpense(e)}`).join('\n');
    await finishButtons(ctx, list ? `✅ Saved:\n${list}` : null);
  });

  bot.action(/^drop:([0-9a-f-]{36})$/, async (ctx) => {
    const cancelled = await agent.cancelReceipt(ctx.from.id, ctx.match[1]!);
    await finishButtons(ctx, cancelled ? 'Cancelled, the receipt is not saved.' : null);
  });

  bot.on('message', (ctx) => ctx.reply('I only understand text and photos of receipts.'));

  return bot;
}

async function downloadPhoto(
  ctx: Context,
  file: PhotoFile,
  caption: string | undefined,
): Promise<ReceiptPhoto | null> {
  try {
    const link = await ctx.telegram.getFileLink(file.id);
    const response = await fetch(link, { signal: AbortSignal.timeout(20_000) });
    // The link holds the bot token, so it must never get into the logs.
    if (!response.ok) throw new Error(`Telegram answered ${response.status}`);
    const bytes = Buffer.from(await response.arrayBuffer());
    if (bytes.length > MAX_PHOTO_BYTES) throw new Error(`Photo has ${bytes.length} bytes`);
    return { base64: bytes.toString('base64'), mediaType: file.mediaType, caption };
  } catch (err) {
    log.error('photo_download_failed', { err });
    return null;
  }
}

/** Telegram counts in seconds. */
const sentAt = (message: { date: number }) => new Date(message.date * 1000);

function showTyping(ctx: Context): () => void {
  const send = () => void ctx.sendChatAction('typing').catch(() => {});
  send();
  const timer = setInterval(send, 4000);
  return () => clearInterval(timer);
}

async function sendText(ctx: Context, text: string): Promise<void> {
  for (const part of splitMessage(text)) {
    await ctx.reply(toTelegramHtml(part), { parse_mode: 'HTML' });
  }
}

/** Replaces the question with the result. A second press must not overwrite that result. */
async function finishButtons(ctx: Context, result: string | null): Promise<void> {
  await ctx.answerCbQuery(result ? undefined : 'This button no longer works').catch(() => {});
  // The work is already done, so the user must hear about it one way or the other.
  if (result) await ctx.editMessageText(result).catch(() => ctx.reply(result));
  else await ctx.editMessageReplyMarkup(undefined).catch(() => {});
}
