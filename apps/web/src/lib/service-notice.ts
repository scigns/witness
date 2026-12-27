/**
 * What the API last said about itself: closed while its database is checked or
 * recovered, or open with security changes that are not final yet. Taken from
 * every answer, so that no page has to ask, and gone with the next good one.
 */

export type ServiceNotice = 'restricted' | 'unconfirmed';

/** As in the API's `confirmed-changes.interceptor.ts`. */
export const UNCONFIRMED_HEADER = 'X-Witness-Unconfirmed-Changes';

let current: ServiceNotice | null = null;
const listeners = new Set<() => void>();

export const currentNotice = (): ServiceNotice | null => current;

export function subscribeToNotice(listener: () => void): () => void {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}

export function setNotice(notice: ServiceNotice | null): void {
  if (notice === current) return;
  current = notice;
  for (const listener of listeners) listener();
}

/** `fetch`, and a look at what the answer says about the service. */
export async function fetchFromApi(input: string, init: RequestInit): Promise<Response> {
  const response = await fetch(input, init);
  if (response.status === 503) {
    const body = (await response
      .clone()
      .json()
      .catch(() => null)) as { error?: { code?: string } } | null;
    if (body?.error?.code === 'ACCESS_RESTRICTED') {
      setNotice('restricted');
      return response;
    }
  }
  setNotice(response.headers?.get(UNCONFIRMED_HEADER) === 'true' ? 'unconfirmed' : null);
  return response;
}
