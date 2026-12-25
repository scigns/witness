/**
 * Real errors from PostgreSQL and its client, passed through Nest's own
 * handler for unexpected errors into the deployed log.
 *
 * Skips itself when DATABASE_URL is unset or PostgreSQL is unreachable.
 */

import { Logger } from '@nestjs/common';
import { BaseExceptionFilter } from '@nestjs/core';

import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { PrismaService } from '../infrastructure/prisma.service.js';
import { describeFailure } from './safe-error.js';
import { StructuredLogger } from './structured-logger.js';

async function connect(): Promise<PrismaService | null> {
  if ((process.env['DATABASE_URL'] ?? '') === '') {
    // eslint-disable-next-line no-console
    console.log('[database-errors.live] skipping: set DATABASE_URL to run this suite.');
    return null;
  }
  const prisma = new PrismaService();
  try {
    await prisma.$connect();
    return prisma;
  } catch (error) {
    // eslint-disable-next-line no-console
    console.log('[database-errors.live] skipping: could not reach PostgreSQL.', error);
    await prisma.$disconnect().catch(() => undefined);
    return null;
  }
}

const prisma = await connect();
const PRIVATE = 'PRIVATE-MARKER';
/** Several lines, a closing brace, and something shaped like a stack. */
const WORDS = `${PRIVATE}\n}\n${PRIVATE}).\n    at ${PRIVATE} (/app/x.js:1:1)`;

describe.skipIf(prisma === null)('database errors in deployed logs (live PostgreSQL)', () => {
  const db = prisma as PrismaService;
  const lines: string[] = [];

  beforeEach(() => {
    lines.length = 0;
    Logger.overrideLogger(
      new StructuredLogger(['error'], {
        service: 'test',
        version: '0',
        buildId: 'b',
        profile: 'pilot',
      }),
    );
    vi.spyOn(process.stderr, 'write').mockImplementation((line) => {
      lines.push(String(line));
      return true;
    });
  });
  afterEach(() => {
    vi.restoreAllMocks();
    Logger.overrideLogger(true);
  });
  afterAll(async () => {
    await db.$disconnect();
  });

  const inScratchTable = (statement: string) =>
    db.$transaction(async (tx) => {
      await tx.$executeRawUnsafe(
        'CREATE TEMP TABLE scratch (words text UNIQUE, CONSTRAINT short CHECK (length(words) > 500)) ON COMMIT DROP',
      );
      if (statement.includes('twice')) {
        await tx.$executeRawUnsafe('ALTER TABLE scratch DROP CONSTRAINT short');
        await tx.$executeRawUnsafe('INSERT INTO scratch VALUES ($1)', WORDS);
      }
      await tx.$executeRawUnsafe('INSERT INTO scratch VALUES ($1)', WORDS);
    });

  it.each<[string, () => Promise<unknown>]>([
    [
      'a call the client rejects',
      () => db.record.create({ data: { title: WORDS, body: { nested: WORDS } } } as never),
    ],
    ['a broken check, which quotes the row', () => inScratchTable('once')],
    ['a duplicate, which quotes the key', () => inScratchTable('twice')],
    ['a cast that quotes its input', () => db.$queryRaw`SELECT ${WORDS}::text::int`],
    [
      'an error raised by a trigger or function',
      () => db.$executeRawUnsafe(`DO $$ BEGIN RAISE EXCEPTION '%', '${WORDS}'; END $$`),
    ],
  ])('keep the kind and place of %s, and none of its words', async (_name, run) => {
    const error = await run().then(
      () => null,
      (caught: unknown) => caught as Error,
    );
    if (error === null) throw new Error('The database accepted it.');
    // Otherwise there would be nothing to withhold.
    expect(error.message).toContain(PRIVATE);

    const response = { reply: vi.fn(), isHeadersSent: () => false, end: vi.fn() };
    new BaseExceptionFilter(response as never).catch(error, {
      getArgByIndex: () => ({}),
    } as never);
    // And as the background jobs report one.
    new Logger('Job').error(`Unhandled error: ${describeFailure(error)}`);

    expect(lines).toHaveLength(2);
    expect(lines.join('')).toMatch(/PrismaClient\w+Error \(message withheld\)/u);
    expect(lines.join('')).not.toContain(PRIVATE);
    expect(JSON.stringify(response.reply.mock.calls)).not.toContain(PRIVATE);
  });
});
