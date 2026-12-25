/**
 * A membership end is an exact, exclusive instant on the server. People think
 * in whole days, so an administrator picks the *last day* of access, in their
 * own time zone, and everyone is shown that day.
 */

/** `YYYY-MM-DD`, the last day of access, to the instant access stops: the following midnight. */
export function endOfAccessFromDay(day: string): string {
  const [year, month, date] = day.split('-').map(Number);
  return new Date(year ?? NaN, (month ?? NaN) - 1, (date ?? NaN) + 1).toISOString();
}

/** The last local day on which access ending at `expiresAt` still works. */
export function lastDayOfAccess(expiresAt: string): Date {
  return new Date(new Date(expiresAt).getTime() - 1);
}

/** The same day as an `<input type="date">` value. */
export function lastDayInputValue(expiresAt: string): string {
  const day = lastDayOfAccess(expiresAt);
  const pad = (value: number, width: number) => String(value).padStart(width, '0');
  return `${pad(day.getFullYear(), 4)}-${pad(day.getMonth() + 1, 2)}-${pad(day.getDate(), 2)}`;
}
