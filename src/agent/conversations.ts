import type Anthropic from '@anthropic-ai/sdk';
import type { Db } from '../db/db.ts';

const IDLE_MINUTES = 60;
const MAX_TURNS = 30;

type Messages = Anthropic.MessageParam[];

/**
 * Conversation memory. The history is only ever appended to. When it gets old or
 * long, or the prompt changes, the next message starts a new conversation.
 */
export class ConversationStore {
  private readonly db: Db;
  private readonly fingerprint: string;

  /** The fingerprint covers everything sent before the messages: model, prompt and tools. */
  constructor(db: Db, fingerprint: string) {
    this.db = db;
    this.fingerprint = fingerprint;
  }

  async load(userId: number, now: Date): Promise<Messages> {
    const [row] = await this.db.query<{ messages: Messages }>(
      `SELECT messages FROM conversations
        WHERE user_id = $1 AND fingerprint = $2 AND turns < $3
          AND updated_at > $4::timestamptz - make_interval(mins => $5::int)`,
      [userId, this.fingerprint, MAX_TURNS, now.toISOString(), IDLE_MINUTES],
    );
    return row?.messages ?? [];
  }

  async save(userId: number, messages: Messages, now: Date): Promise<void> {
    const turns = messages.filter(isUserTurn).length;
    await this.db.query(
      `INSERT INTO conversations (user_id, fingerprint, turns, messages, updated_at)
       VALUES ($1, $2, $3, $4::json, $5::timestamptz)
       ON CONFLICT (user_id) DO UPDATE SET
         fingerprint = EXCLUDED.fingerprint,
         turns       = EXCLUDED.turns,
         messages    = EXCLUDED.messages,
         updated_at  = EXCLUDED.updated_at`,
      [userId, this.fingerprint, turns, JSON.stringify(messages), now.toISOString()],
    );
  }

  /** Tells the model about something that happened outside the chat. */
  async addEvent(userId: number, event: string, now: Date): Promise<void> {
    const messages = await this.load(userId, now);
    messages.push({ role: 'user', content: `<event>${event}</event>` });
    await this.save(userId, messages, now);
  }

  async reset(userId: number): Promise<void> {
    await this.db.query('DELETE FROM conversations WHERE user_id = $1', [userId]);
  }
}

/** Tool results also have the role "user", but they are not a turn of the user. */
function isUserTurn(message: Anthropic.MessageParam): boolean {
  if (message.role !== 'user') return false;
  return (
    typeof message.content === 'string' || !message.content.some((b) => b.type === 'tool_result')
  );
}
