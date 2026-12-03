export const PERIODS = [
  'today',
  'yesterday',
  'this_week',
  'last_week',
  'last_7_days',
  'this_month',
  'last_month',
  'this_year',
  'last_year',
  'all',
  'custom',
] as const;
export type Period = (typeof PERIODS)[number];

/** Calendar days (YYYY-MM-DD), both inclusive. A null start means "from the beginning". */
export interface DateRange {
  from: string | null;
  to: string;
}

/** Wall-clock time in a time zone as YYYY-MM-DDTHH:mm. Such strings sort by time. */
export function localTime(at: Date, timeZone: string): string {
  return new Intl.DateTimeFormat('sv-SE', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  })
    .format(at)
    .replace(' ', 'T');
}

/** Years before 1900 are misread digits, and Postgres has no year 0000 at all. */
export function isCalendarDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || value < '1900') return false;
  const parsed = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().startsWith(value);
}

// Plain calendar maths. UTC is used only because its days are always 24 hours long.
function addDays(date: string, days: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/** Weeks start on Monday. Reports never look past today. */
export function resolvePeriod(
  period: Period,
  today: string,
  custom: { from?: string | undefined; to?: string | undefined } = {},
): DateRange {
  const sinceMonday = (new Date(`${today}T00:00:00Z`).getUTCDay() + 6) % 7;
  const monday = addDays(today, -sinceMonday);
  const monthStart = `${today.slice(0, 7)}-01`;
  const year = Number(today.slice(0, 4));

  switch (period) {
    case 'today':
      return { from: today, to: today };
    case 'yesterday':
      return { from: addDays(today, -1), to: addDays(today, -1) };
    case 'this_week':
      return { from: monday, to: today };
    case 'last_week':
      return { from: addDays(monday, -7), to: addDays(monday, -1) };
    case 'last_7_days':
      return { from: addDays(today, -6), to: today };
    case 'this_month':
      return { from: monthStart, to: today };
    case 'last_month': {
      const end = addDays(monthStart, -1);
      return { from: `${end.slice(0, 7)}-01`, to: end };
    }
    case 'this_year':
      return { from: `${year}-01-01`, to: today };
    case 'last_year':
      return { from: `${year - 1}-01-01`, to: `${year - 1}-12-31` };
    case 'all':
      return { from: null, to: today };
    case 'custom': {
      const to = custom.to && custom.to < today ? custom.to : today;
      return { from: custom.from ?? null, to };
    }
  }
}
