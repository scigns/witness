import type { CallHandler, ExecutionContext } from '@nestjs/common';
import { lastValueFrom, of, throwError, defer } from 'rxjs';
import { describe, expect, it } from 'vitest';

import {
  ChangeNotConfirmedError,
  ConfirmedChangesInterceptor,
  UNCONFIRMED_HEADER,
} from './confirmed-changes.interceptor.js';
import type { SecurityJournalService } from './security-journal.service.js';

/** A journal, and an archive that has it up to `archived` and may be unreachable. */
class Journal {
  sequence = 4n;
  archived = 4n;
  reachable = true;
  asked = 0;
  get hasUnconfirmed() {
    return this.archived < this.sequence;
  }
  position = async () => this.sequence;
  confirm = async (sequence: bigint) => {
    this.asked += 1;
    if (this.reachable) this.archived = this.sequence;
    return this.archived >= sequence;
  };
}

function setUp() {
  const journal = new Journal();
  const interceptor = new ConfirmedChangesInterceptor(journal as unknown as SecurityJournalService);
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
  return { journal, send, revoke, headers };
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

  it('is not said to be done when the journal cannot be read', async () => {
    const { journal, send } = setUp();
    let reads = 0;
    journal.position = async () => {
      reads += 1;
      if (reads > 1) throw new Error('gone');
      return 4n;
    };
    await expect(send('POST', '/x', () => of('done'))).rejects.toThrow(ChangeNotConfirmedError);
  });
});
