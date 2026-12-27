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
 * request made again gets the same answer until the archive has the first.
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

import { SecurityJournalService } from './security-journal.service.js';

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
  /** Requests that got that answer, by what the archive has to have first. */
  private readonly unconfirmed = new Map<string, bigint>();

  constructor(private readonly journal: SecurityJournalService) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    if (context.getType() !== 'http') return next.handle();
    const request = context.switchToHttp().getRequest<Request>();
    const response = context.switchToHttp().getResponse<Response>();
    this.mark(response);
    if (SAFE_METHODS.has(request.method)) return next.handle();
    const what = `${request.method} ${request.path}`;
    return from(this.journal.position()).pipe(
      mergeMap((before) =>
        next.handle().pipe(
          mergeMap(async (answer: unknown) => {
            await this.settle(what, before, response);
            return answer;
          }),
          catchError(async (error: unknown) => {
            // "It is not there any more" says that it was done, too.
            if (!(error instanceof ChangeNotConfirmedError) && this.unconfirmed.has(what)) {
              await this.settle(what, null, response);
            }
            throw error;
          }),
        ),
      ),
    );
  }

  private async settle(what: string, before: bigint | null, response: Response): Promise<void> {
    const now = before === null ? null : await this.journal.position().catch(() => null);
    if (before !== null && now === null) throw new ChangeNotConfirmedError();
    const wanted = now !== null && now > before! ? now : this.unconfirmed.get(what);
    if (wanted === undefined) return;
    if (await this.journal.confirm(wanted)) {
      for (const [one, sequence] of this.unconfirmed) {
        if (sequence <= wanted) this.unconfirmed.delete(one);
      }
      return;
    }
    this.unconfirmed.set(what, wanted);
    this.mark(response);
    throw new ChangeNotConfirmedError();
  }

  private mark(response: Response): void {
    if (this.journal.hasUnconfirmed && !response.headersSent) {
      response.setHeader(UNCONFIRMED_HEADER, 'true');
    }
  }
}
