/** Telegram refuses longer messages. */
export const MAX_MESSAGE_LENGTH = 4096;

/** Cuts long text at line breaks, or at spaces if a line itself is too long. */
export function splitMessage(text: string, limit = MAX_MESSAGE_LENGTH): string[] {
  const parts: string[] = [];
  let rest = text.trim();
  while (rest.length > limit) {
    const head = rest.slice(0, limit + 1);
    let cut = head.lastIndexOf('\n');
    if (cut <= 0) cut = head.lastIndexOf(' ');
    if (cut <= 0) {
      cut = limit;
      // Do not cut an emoji in half.
      if (/[\uD800-\uDBFF]/.test(rest.charAt(cut - 1))) cut--;
    }
    parts.push(rest.slice(0, cut).trimEnd());
    rest = rest.slice(cut).trimStart();
  }
  if (rest) parts.push(rest);
  return parts;
}

/** Turns **bold** into Telegram HTML. Everything else stays plain text. */
export function toTelegramHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/\*\*([^*\n]+)\*\*/g, '<b>$1</b>');
}
