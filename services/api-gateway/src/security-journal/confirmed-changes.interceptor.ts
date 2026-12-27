/**
 * Nobody is told that something was revoked, withdrawn or erased until the
 * archive outside this host has it as well: if the host were lost the moment
 * after, a restored backup would still have to be told.
 *
 * It asks after every request that may change something, whatever it is about,
 * so no route can be forgotten. If the journal did not move there is nothing to
 * wait for. If it did, and the archive does not have it in time, the answer is
 * that the change is in force here and is not confirmed. That is an error and
 * not a success with a remark, so that nothing takes it for one. The same
 * request made again gets the same answer until the archive has the first,
 * whichever API instance it reaches and whether or not the first one still
 * runs: what it goes by is in the database, and nothing of it only in memory.
 *
 * Somebody else's change at the same moment is waited for too. That costs a
 * moment, and only while the archive cannot be reached an answer.
 */

import {
  HttpException,
  HttpStatus,
  Injectable,
  type CallHandler,
  type ExecutionContext,
  type NestInterceptor,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import { catchError, from, mergeMap, type Observable } from 'rxjs';

import { SecurityJournalService, type StartedRequest } from './security-journal.service.js';

/** On every answer while something in force here is not in the archive. */
export const UNCONFIRMED_HEADER = 'X-Witness-Unconfirmed-Changes';

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

export class ChangeNotConfirmedError extends HttpException {
  constructor() {
    super(
      {
        error: {
          code: 'SECURITY_CHANGE_NOT_CONFIRMED',
          message:
            'This is in force now, but it is not final yet: Witness could not confirm that it is ' +
            'recorded outside this server. If the server were lost before then, it might have to ' +
            'be done again. Witness keeps trying. Look again in a few minutes.',
        },
      },
      HttpStatus.SERVICE_UNAVAILABLE,
    );
    this.name = 'ChangeNotConfirmedError';
  }
}

@Injectable()
export class ConfirmedChangesInterceptor implements NestInterceptor {
  constructor(private readonly journal: SecurityJournalService) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    if (context.getType() !== 'http') return next.handle();
    const request = context.switchToHttp().getRequest<Request>();
    const response = context.switchToHttp().getResponse<Response>();
    return from(this.start(request, response)).pipe(
      mergeMap((started) => {
        if (started === null) return next.handle();
        return next.handle().pipe(
          mergeMap(async (answer: unknown) => {
            await this.settle(started, response, 'done');
            return answer;
          }),
          catchError(async (error: unknown) => {
            // "It is not there any more" says that it was done, too.
            if (!(error instanceof ChangeNotConfirmedError)) {
              await this.settle(started, response, 'failed');
            }
            throw error;
          }),
        );
      }),
    );
  }

  private async start(request: Request, response: Response): Promise<StartedRequest | null> {
    if (await this.journal.hasUnconfirmed()) mark(response);
    if (SAFE_METHODS.has(request.method)) return null;
    return this.journal.begin(`${request.method} ${request.path}`);
  }

  private async settle(
    started: StartedRequest,
    response: Response,
    how: 'done' | 'failed',
  ): Promise<void> {
    const ended = await this.journal.end(started).catch(() => null);
    // One that failed is not said to be done, unless it was already.
    const own = how === 'done' ? ended?.own : null;
    const wanted = [own, ended?.earlier].filter((one) => one != null);
    if (ended !== null && wanted.length === 0) return;
    if (ended !== null) {
      const last = wanted.reduce((one, other) => (one > other ? one : other));
      if (await this.journal.confirm(last)) return;
    }
    mark(response);
    throw new ChangeNotConfirmedError();
  }
}

function mark(response: Response): void {
  if (!response.headersSent) response.setHeader(UNCONFIRMED_HEADER, 'true');
}
