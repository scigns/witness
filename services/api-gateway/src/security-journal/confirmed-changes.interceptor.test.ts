import type { CallHandler, ExecutionContext } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { lastValueFrom, of, throwError, defer } from 'rxjs';
import { describe, expect, it } from 'vitest';

import {
  ChangeNotConfirmedError,
  ConfirmedChangesInterceptor,
  UNCONFIRMED_HEADER,
} from './confirmed-changes.interceptor.js';
import type { SecurityJournalService, StartedRequest } from './security-journal.service.js';

/** The database that every instance shares, and an archive that may be unreachable. */
class Shared {
  sequence = 4n;
  archived = 4n;
  reachable = true;
  asked = 0;
  readonly requests = new Map<string, { what: string; from: bigint; to: bigint | null }>();
}

/** One instance's view of it. It keeps nothing itself. */
class Journal {
  constructor(private readonly shared: Shared) {}
  hasUnconfirmed = async () => this.shared.archived < this.shared.sequence;
  begin = async (what: string): Promise<StartedRequest> => {
    const [id, from] = [randomUUID(), this.shared.sequence];
    this.shared.requests.set(id, { what, from, to: null });
    return { id, request: what, from };
  };
  end = async ({ id, request, from }: StartedRequest) => {
    const { requests, sequence, archived } = this.shared;
    const earlier = [...requests]
      .filter(([other, { what, from: start }]) => {
        return other !== id && what === request && start < sequence;
      })
      .map(([, { to }]) => to ?? sequence)
      .filter((to) => to > archived)
      .at(-1);
    if (sequence === from) requests.delete(id);
    else requests.set(id, { what: request, from, to: sequence });
    return { own: sequence === from ? null : sequence, earlier: earlier ?? null };
  };
  confirm = async (sequence: bigint) => {
    this.shared.asked += 1;
    if (this.shared.reachable) this.shared.archived = this.shared.sequence;
    return this.shared.archived >= sequence;
  };
}

function setUp(journal = new Shared()) {
  const own = new Journal(journal);
  const interceptor = new ConfirmedChangesInterceptor(own as unknown as SecurityJournalService);
  const headers = new Map<string, string>();
  const send = (method: string, path: string, handle: CallHandler['handle']) => {
    headers.clear();
    const context = {
      getType: () => 'http',
      switchToHttp: () => ({
        getRequest: () => ({ method, path }),
        getResponse: () => ({
          headersSent: false,
          setHeader: (name: string, value: string) => headers.set(name, value),
        }),
      }),
    } as unknown as ExecutionContext;
    return lastValueFrom(interceptor.intercept(context, { handle }));
  };
  const revoke = () =>
    defer(async () => {
      journal.sequence += 1n;
      return 'revoked';
    });
  return { journal, own, send, revoke, headers };
}

describe('a change that takes something away', () => {
  it('is answered once the archive has it', async () => {
    const { journal, send, revoke } = setUp();
    await expect(send('DELETE', '/x', revoke)).resolves.toBe('revoked');
    expect(journal.archived).toBe(journal.sequence);
  });

  it('is not said to be done while the archive cannot be reached, nor when asked again', async () => {
    const { journal, send, revoke, headers } = setUp();
    journal.reachable = false;
    await expect(send('DELETE', '/x', revoke)).rejects.toThrow(ChangeNotConfirmedError);
    expect(headers.get(UNCONFIRMED_HEADER)).toBe('true');
    // It is gone here, so the second time there is nothing left to do.
    await expect(send('DELETE', '/x', () => of('already'))).rejects.toThrow(
      ChangeNotConfirmedError,
    );
    const gone = () => throwError(() => new Error('not found'));
    await expect(send('DELETE', '/x', gone)).rejects.toThrow(ChangeNotConfirmedError);
    // Once the archive has the first, the answer is whatever it is.
    journal.reachable = true;
    await expect(send('DELETE', '/x', gone)).rejects.toThrow('not found');
    await expect(send('DELETE', '/x', () => of('already'))).resolves.toBe('already');
  });

  it('holds nothing else up, and shows on every answer meanwhile', async () => {
    const { journal, send, revoke, headers } = setUp();
    journal.reachable = false;
    await expect(send('DELETE', '/x', revoke)).rejects.toThrow(ChangeNotConfirmedError);
    const { asked } = journal;
    await expect(send('POST', '/notes', () => of('kept'))).resolves.toBe('kept');
    await expect(send('GET', '/x', () => of('list'))).resolves.toBe('list');
    expect(headers.get(UNCONFIRMED_HEADER)).toBe('true');
    expect(journal.asked).toBe(asked);
  });

  it('is not said to be done by another instance either, nor by one started since', async () => {
    const first = setUp();
    const { journal } = first;
    journal.reachable = false;
    await expect(first.send('DELETE', '/x', first.revoke)).rejects.toThrow(ChangeNotConfirmedError);
    const second = setUp(journal);
    const gone = () => throwError(() => new Error('not found'));
    await expect(second.send('DELETE', '/x', gone)).rejects.toThrow(ChangeNotConfirmedError);
    await expect(second.send('GET', '/x', () => of('list'))).resolves.toBe('list');
    expect(second.headers.get(UNCONFIRMED_HEADER)).toBe('true');
    journal.reachable = true;
    await expect(second.send('DELETE', '/x', gone)).rejects.toThrow('not found');
  });

  it('is known elsewhere though the instance was lost before it could answer', async () => {
    const { journal, own } = setUp();
    journal.reachable = false;
    await own.begin('DELETE /x');
    journal.sequence += 1n;
    const { send } = setUp(journal);
    const gone = () => throwError(() => new Error('not found'));
    await expect(send('DELETE', '/x', gone)).rejects.toThrow(ChangeNotConfirmedError);
    await expect(send('DELETE', '/y', gone)).rejects.toThrow('not found');
  });

  it('leaves the reason alone when it failed', async () => {
    const { journal, send } = setUp();
    journal.reachable = false;
    const failed = () =>
      defer(async () => {
        journal.sequence += 1n;
        throw new Error('cut short');
      });
    await expect(send('POST', '/x', failed)).rejects.toThrow('cut short');
    await expect(send('POST', '/x', () => of('already'))).rejects.toThrow(ChangeNotConfirmedError);
  });

  it('is not begun if that cannot be written down, nor said to be done if it cannot be read', async () => {
    const { own, send } = setUp();
    own.end = () => Promise.reject(new Error('gone'));
    await expect(send('POST', '/x', () => of('done'))).rejects.toThrow(ChangeNotConfirmedError);
    own.begin = () => Promise.reject(new Error('gone'));
    let begun = false;
    const handle = () => {
      begun = true;
      return of('done');
    };
    await expect(send('POST', '/x', handle)).rejects.toThrow('gone');
    expect(begun).toBe(false);
  });
});
