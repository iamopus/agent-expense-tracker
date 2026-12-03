import { Telegram } from 'telegraf';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ExpenseAgent } from '../src/agent/agent.ts';
import { loadConfig } from '../src/config.ts';
import { createBot } from '../src/telegram/bot.ts';
import { splitMessage, toTelegramHtml } from '../src/telegram/format.ts';

const USER = 1;
const SENT_AT = new Date('2026-12-01T20:00:00Z');
const CONFIRMATION = '11111111-2222-3333-4444-555555555555';
const expense = {
  id: 7,
  amount: '85.00',
  currency: 'UAH',
  category: 'cafe',
  description: 'coffee',
  spent_at: '2026-12-02 12:00',
};

beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

/** The bot with Telegram replaced by a recorder. */
function setUp(agent: Partial<Record<keyof ExpenseAgent, unknown>>, failOn?: string) {
  const bot = createBot('1:token', new Set([USER]), agent as unknown as ExpenseAgent);
  bot.botInfo = { id: 99, is_bot: true, first_name: 'Bot', username: 'test_bot' } as any;
  const calls: { method: string; payload: any }[] = [];
  // On the prototype, because Telegraf makes a new client for every update.
  vi.spyOn(Telegram.prototype, 'callApi').mockImplementation((async (method: string, payload: any) => {
    if (method === failOn) throw new Error('Telegram is down');
    if (method === 'getFile') return { file_path: `photos/${payload.file_id}.jpg` };
    if (method !== 'sendChatAction') calls.push({ method, payload });
    return true;
  }) as any);

  const from = (id: number) => ({ id, is_bot: false, first_name: 'User' });
  return {
    calls,
    send: (text: string, { userId = USER, chatType = 'private' } = {}) =>
      bot.handleUpdate({
        update_id: 1,
        message: {
          message_id: 10,
          date: SENT_AT.getTime() / 1000,
          chat: { id: 5, type: chatType },
          from: from(userId),
          text,
          ...(text.startsWith('/') && {
            entities: [{ type: 'bot_command', offset: 0, length: text.length }],
          }),
        },
      } as any),
    sendFile: (file: object) =>
      bot.handleUpdate({
        update_id: 3,
        message: {
          message_id: 12,
          date: SENT_AT.getTime() / 1000,
          chat: { id: 5, type: 'private' },
          from: from(USER),
          caption: 'lunch',
          ...file,
        },
      } as any),
    press: (data: string, userId = USER) =>
      bot.handleUpdate({
        update_id: 2,
        callback_query: {
          id: 'q',
          chat_instance: 'c',
          from: from(userId),
          data,
          message: { message_id: 11, date: 0, chat: { id: 5, type: 'private' }, text: '?' },
        },
      } as any),
  };
}

describe('bot', () => {
  it('passes the message to the agent and sends its answer', async () => {
    const handleMessage = vi.fn(async () => ({ ok: true, text: '**85** <UAH>', confirmations: [] }));
    const { send, calls } = setUp({ handleMessage });
    await send('coffee 85');
    expect(handleMessage).toHaveBeenCalledWith(USER, 'coffee 85', '5:10', SENT_AT);
    expect(calls).toMatchObject([
      { method: 'sendMessage', payload: { text: '<b>85</b> &lt;UAH&gt;', parse_mode: 'HTML' } },
    ]);
  });

  it('ignores strangers and group chats', async () => {
    const handleMessage = vi.fn();
    const confirmDeletion = vi.fn();
    const { send, press, calls } = setUp({ handleMessage, confirmDeletion });
    await send('hello', { userId: 2 });
    await send('hello', { chatType: 'group' });
    await press(`delete:${CONFIRMATION}`, 2);
    expect(handleMessage).not.toHaveBeenCalled();
    expect(confirmDeletion).not.toHaveBeenCalled();
    expect(calls).toEqual([]);
  });

  it('shows buttons before deleting', async () => {
    const confirmations = [{ confirmationId: CONFIRMATION, expense }];
    const { send, calls } = setUp({
      handleMessage: async () => ({ ok: true, text: 'Please confirm', confirmations }),
    });
    await send('delete it');
    const buttons = calls[1]!.payload.reply_markup.inline_keyboard.flat();
    expect(buttons.map((b: any) => b.callback_data)).toEqual([
      `delete:${CONFIRMATION}`,
      `keep:${CONFIRMATION}`,
    ]);
  });

  it('replaces the question with the result', async () => {
    const confirmDeletion = vi.fn(async () => expense);
    const { press, calls } = setUp({ confirmDeletion });
    await press(`delete:${CONFIRMATION}`);
    expect(confirmDeletion).toHaveBeenCalledWith(USER, CONFIRMATION);
    expect(calls.map((c) => c.method)).toEqual(['answerCallbackQuery', 'editMessageText']);
    expect(calls[1]!.payload.text).toContain('Deleted: #7');
  });

  it('does not overwrite the result when an old button is pressed', async () => {
    const { press, calls } = setUp({ confirmDeletion: async () => null });
    await press(`delete:${CONFIRMATION}`);
    expect(calls.map((c) => c.method)).toEqual(['answerCallbackQuery', 'editMessageReplyMarkup']);
  });

  it('tells the user what was saved before a failure', async () => {
    const { send, calls } = setUp({
      handleMessage: async () => ({ ok: false, reason: 'error', saved: [expense] }),
    });
    await send('coffee 85');
    expect(calls[0]!.payload.text).toContain('#7 · 85.00 UAH');
    expect(calls[0]!.payload.text).toContain('No need to send it again');
  });

  it('keeps running when Telegram fails', async () => {
    const handleMessage = async () => ({ ok: true, text: 'ok', confirmations: [] });
    const { send } = setUp({ handleMessage }, 'sendMessage');
    await expect(send('coffee 85')).resolves.toBeUndefined();
  });

  it('warns the user when the answer was lost, because the expense may be saved', async () => {
    const handleMessage = async () => ({ ok: true, text: 'ok', confirmations: [] });
    const { send, calls } = setUp({ handleMessage });
    vi.mocked(Telegram.prototype.callApi).mockImplementationOnce(async () => true as any); // typing
    vi.mocked(Telegram.prototype.callApi).mockRejectedValueOnce(new Error('Telegram is down'));
    await send('coffee 85');
    expect(calls.at(-1)!.payload.text).toContain('Before you send it again');
  });

  it.each(['delete', 'keep', 'save', 'drop'])('answers the "%s" button on failure', async (button) => {
    const fail = async () => Promise.reject(new Error('Database is down'));
    const { press, calls } = setUp({
      confirmDeletion: fail,
      cancelDeletion: fail,
      confirmReceipt: fail,
      cancelReceipt: fail,
    });
    await press(`${button}:${CONFIRMATION}`);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      method: 'answerCallbackQuery',
      payload: { text: 'That did not work. Please press again.' },
    });
  });

  it('sends the result as a message if the question cannot be edited', async () => {
    const { press, calls } = setUp({ confirmDeletion: async () => expense }, 'editMessageText');
    await press(`delete:${CONFIRMATION}`);
    expect(calls.at(-1)).toMatchObject({ method: 'sendMessage' });
    expect(calls.at(-1)!.payload.text).toContain('Deleted: #7');
  });

  it('starts a new conversation on /reset', async () => {
    const resetConversation = vi.fn(async () => {});
    const { send, calls } = setUp({ resetConversation });
    await send('/reset');
    expect(resetConversation).toHaveBeenCalledWith(USER);
    expect(calls).toHaveLength(1);
  });
});

describe('receipts', () => {
  const receipt = {
    merchant: 'Shop',
    spentAtLocal: '2026-12-01T18:30',
    currency: 'UAH',
    total: 85,
    items: [{ category: 'cafe', amount: 85, description: 'coffee' }],
    warnings: [],
  };
  const draft = { ok: true, draft: { draftId: CONFIRMATION, receipt } };
  const photo = { photo: [{ file_id: 'small' }, { file_id: 'large', file_size: 1000 }] };
  const image = (mime_type: string, file_size = 1000) => ({
    document: { file_id: 'doc', mime_type, file_size },
  });
  const download = vi.fn();

  beforeEach(() => {
    download.mockReset().mockImplementation(async () => new Response('bytes'));
    vi.stubGlobal('fetch', download);
    return () => vi.unstubAllGlobals();
  });

  it('reads the largest photo and shows a draft with buttons', async () => {
    const handleReceipt = vi.fn(async () => draft);
    const { sendFile, calls } = setUp({ handleReceipt });
    await sendFile(photo);
    expect(String(download.mock.calls[0]![0])).toContain('photos/large.jpg');
    const base64 = Buffer.from('bytes').toString('base64');
    const sent = { base64, mediaType: 'image/jpeg', caption: 'lunch' };
    expect(handleReceipt).toHaveBeenCalledWith(USER, sent, '5:12', SENT_AT);
    expect(calls[0]!.payload.text).toContain('Total: 85.00 UAH');
    const buttons = calls[0]!.payload.reply_markup.inline_keyboard.flat();
    expect(buttons.map((b: any) => b.callback_data)).toEqual([
      `save:${CONFIRMATION}`,
      `drop:${CONFIRMATION}`,
    ]);
  });

  it('reads a photo sent as a file', async () => {
    const handleReceipt = vi.fn(async (_user: number, _photo: unknown, _key: string) => draft);
    await setUp({ handleReceipt }).sendFile(image('image/png'));
    expect(handleReceipt.mock.calls[0]![1]).toMatchObject({ mediaType: 'image/png' });
  });

  it.each([
    ['another kind of file', image('application/pdf'), 'I only understand'],
    ['a file that is too big', image('image/png', 9_000_000), 'too big'],
  ])('does not download %s', async (_, file, expected) => {
    const { sendFile, calls } = setUp({});
    await sendFile(file);
    expect(download).not.toHaveBeenCalled();
    expect(calls[0]!.payload.text).toContain(expected);
  });

  it.each([
    ['refuses', async () => new Response('', { status: 404 })],
    ['cannot be reached', async () => Promise.reject(new TypeError('fetch failed'))],
    ['sends too much', async () => new Response('x'.repeat(4_000_000))],
  ])('asks to try again when Telegram %s, without logging the token', async (_, answer) => {
    download.mockImplementation(answer);
    const { sendFile, calls } = setUp({});
    await sendFile(photo);
    expect(calls[0]!.payload.text).toContain('could not download');
    expect(vi.mocked(console.error).mock.calls.join()).not.toContain('1:token');
  });

  it('explains the daily limit', async () => {
    const limit = async () => ({ ok: false, reason: 'limit', saved: [] });
    const { send, sendFile, calls } = setUp({ handleMessage: limit, handleReceipt: limit });
    await send('coffee 85');
    await sendFile(photo);
    expect(calls).toHaveLength(2);
    for (const call of calls) expect(call.payload.text).toContain('daily limit');
  });

  it('explains why a photo was not read', async () => {
    const { sendFile, calls } = setUp({
      handleReceipt: async () => ({ ok: false, reason: 'not_receipt' }),
    });
    await sendFile(photo);
    expect(calls[0]!.payload.text).toContain('I see no receipt here');
  });

  it('replaces the draft with the result of the button', async () => {
    const confirmReceipt = vi.fn(async () => [expense]);
    const cancelReceipt = vi.fn(async () => true);
    const { press, calls } = setUp({ confirmReceipt, cancelReceipt });
    await press(`save:${CONFIRMATION}`);
    await press(`drop:${CONFIRMATION}`);
    expect(confirmReceipt).toHaveBeenCalledWith(USER, CONFIRMATION);
    expect(cancelReceipt).toHaveBeenCalledWith(USER, CONFIRMATION);
    const texts = calls.filter((c) => c.method === 'editMessageText').map((c) => c.payload.text);
    expect(texts[0]).toContain('Saved:\n• #7');
    expect(texts[1]).toContain('the receipt is not saved');
  });
});

describe('format', () => {
  it('turns bold into HTML and escapes the rest', () => {
    expect(toTelegramHtml('**A&B** <i> * x')).toBe('<b>A&amp;B</b> &lt;i&gt; * x');
  });

  it('splits long text at line breaks and loses nothing', () => {
    const lines = Array.from({ length: 600 }, (_, i) => `• record number ${i}`);
    const parts = splitMessage(lines.join('\n'));
    expect(parts.length).toBeGreaterThan(1);
    expect(parts.every((p) => p.length <= 4096)).toBe(true);
    expect(parts.join('\n')).toBe(lines.join('\n'));
  });

  it('does not cut an emoji in half', () => {
    expect(splitMessage('a😀😀', 2)).toEqual(['a', '😀', '😀']);
  });
});

describe('config', () => {
  const env = {
    ANTHROPIC_API_KEY: 'k',
    TELEGRAM_BOT_TOKEN: 't',
    DATABASE_URL: 'postgres://x',
    ALLOWED_TELEGRAM_USER_IDS: '1, 2',
  };

  it('fills in defaults, also for empty lines in .env', () => {
    expect(loadConfig({ ...env, TIMEZONE: '', AGENT_EFFORT: '', DAILY_LIMIT_USD: '' })).toMatchObject({
      allowedUserIds: new Set([1, 2]),
      timeZone: 'Europe/Kyiv',
      effort: undefined,
      model: 'claude-haiku-5-5',
      dailyLimitUsd: 1,
    });
  });

  it.each([
    ['ANTHROPIC_API_KEY', ''],
    ['ALLOWED_TELEGRAM_USER_IDS', 'me'],
    ['ALLOWED_TELEGRAM_USER_IDS', ''],
    ['TIMEZONE', 'Kyiv'],
    ['AGENT_EFFORT', 'huge'],
    ['AGENT_MODEL', 'claude-unknown'],
    ['DAILY_LIMIT_USD', '0'],
    ['DAILY_LIMIT_USD', '1,5'],
    ['DAILY_LIMIT_USD', 'Infinity'],
  ])('refuses %s=%s and names the variable', (name, value) => {
    expect(() => loadConfig({ ...env, [name]: value })).toThrow(name);
  });

  it('refuses effort for the model that does not have it', () => {
    const haiku45 = { ...env, AGENT_MODEL: 'claude-haiku-4-5' };
    expect(loadConfig(haiku45).model).toBe('claude-haiku-4-5');
    expect(() => loadConfig({ ...haiku45, AGENT_EFFORT: 'low' })).toThrow('AGENT_EFFORT');
  });
});
