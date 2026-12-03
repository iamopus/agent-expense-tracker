import { AsyncLocalStorage } from 'node:async_hooks';

type Fields = Record<string, unknown>;

const shared = new AsyncLocalStorage<Fields>();

/** Adds the fields to every line logged while `run` works, however deep in the code. */
export function withLogFields<T>(fields: Fields, run: () => T): T {
  return shared.run({ ...shared.getStore(), ...fields }, run);
}

/**
 * One JSON object per line. Never log what users write or spend: pass ids, names and
 * numbers instead.
 */
export const log = {
  info: (event: string, fields?: Fields) => console.log(format('info', event, fields)),
  warn: (event: string, fields?: Fields) => console.error(format('warn', event, fields)),
  error: (event: string, fields?: Fields) => console.error(format('error', event, fields)),
};

function format(level: string, event: string, fields?: Fields): string {
  const start = { time: new Date().toISOString(), level, event };
  try {
    const line = { ...start, ...shared.getStore(), ...fields };
    return hideSecrets(
      JSON.stringify(line, (_, value) => (value instanceof Error ? describe(value) : value)),
    );
  } catch {
    // A value that JSON cannot hold must not break the code that only wanted to log it.
    return JSON.stringify({ ...start, unprintable: true });
  }
}

/** Library errors also carry requests and user data, so only these fields are kept. */
function describe(err: Error): Fields {
  const { code, status, requestID } = err as Error & Fields;
  const cause = err.cause instanceof Error ? `${err.cause.name}: ${err.cause.message}` : undefined;
  return {
    name: err.name,
    message: err.message,
    code,
    status,
    requestID,
    cause,
    stack: err.stack,
  };
}

/** The last line of defence: a token can get into an error text through a URL. */
function hideSecrets(line: string): string {
  return line
    .replace(/(bot\d+:)[\w-]+/g, '$1[hidden]')
    .replace(/sk-ant-[\w-]+/g, '[hidden]')
    .replace(/(postgres(?:ql)?:\/\/[^:/\s]*:)[^\s"]*@/g, '$1[hidden]@');
}
