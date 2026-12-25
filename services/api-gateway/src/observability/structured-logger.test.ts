import { readdirSync, readFileSync } from 'node:fs';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { describeFailure } from './safe-error.js';
import { StructuredLogger } from './structured-logger.js';

const PRIVATE = 'PRIVATE-MARKER';

describe('deployed logs', () => {
  const lines: string[] = [];
  const logger = new StructuredLogger(['error', 'warn', 'log'], {
    service: 'test',
    version: '0',
    buildId: 'b',
    profile: 'pilot',
  });

  beforeEach(() => {
    lines.length = 0;
    const capture = (line: unknown) => {
      lines.push(String(line));
      return true;
    };
    vi.spyOn(process.stderr, 'write').mockImplementation(capture);
    vi.spyOn(process.stdout, 'write').mockImplementation(capture);
  });
  afterEach(() => vi.restoreAllMocks());

  // Shapes no pattern was written for. What matters is that none is needed.
  it.each([
    ['a value over several lines', `Failing row contains (1, first\n${PRIVATE}\n}\n${PRIVATE}).`],
    ['lines that look like a stack', `bad\n    at ${PRIVATE} (/app/x.js:1:2)\n    at y`],
    ['the message is all there is', PRIVATE],
    ['a format from some other library', `ERR <<${PRIVATE}>> near "${PRIVATE}"`],
    ['nothing to quote', ''],
  ])('an unexpected error keeps its kind and place, not its message: %s', (_name, message) => {
    const error = new TypeError(message);
    logger.error(error.message, error.stack, 'ExceptionsHandler');

    const line = JSON.parse(lines.join('')) as { message: string; stack: string };
    expect(line.message).toBe('TypeError (message withheld)');
    expect(line.stack).toContain('structured-logger.test.ts');
    expect(lines.join('')).not.toContain(PRIVATE);
  });

  it('withholds an unexpected error that has no usable stack', () => {
    logger.error(PRIVATE, 'ExceptionsHandler');
    logger.error(PRIVATE, undefined, 'ExceptionsHandler');
    logger.error('changed since', `Error: ${PRIVATE}\n    at ${PRIVATE} (x.js:1:1)`, 'Anything');
    logger.error('', `${PRIVATE}Error: x`, 'Anything');
    expect(lines).toHaveLength(4);
    expect(lines.join('')).not.toContain(PRIVATE);
  });

  it('still says why the API could not start, unless a query was refused', () => {
    const missing = new Error('No provider for StoragePort');
    logger.error(missing.message, missing.stack, 'ExceptionHandler');
    expect(lines.join('')).toContain('No provider for StoragePort');

    class PrismaClientUnknownRequestError extends Error {
      override name = 'PrismaClientUnknownRequestError';
    }
    const refused = new PrismaClientUnknownRequestError(PRIVATE);
    // Prisma's own stacks open with the class name, as these do.
    const stack = `PrismaClientUnknownRequestError: ${refused.stack?.replace(/^Error: /u, '')}`;
    logger.error(refused.message, stack, 'ExceptionHandler');
    expect(lines.join('')).not.toContain(PRIVATE);
  });

  it('reads only fields that cannot hold content', () => {
    const failure = Object.assign(new Error(PRIVATE), {
      code: PRIVATE,
      signal: PRIVATE,
      stderr: PRIVATE,
      cmd: PRIVATE,
      meta: { code: PRIVATE, message: PRIVATE, target: [PRIVATE] },
      cause: { code: PRIVATE, message: PRIVATE },
    });
    expect(describeFailure(failure)).toBe('Error');
    expect(describeFailure(PRIVATE)).toBe('Error');
    expect(describeFailure(Object.assign(new Error(PRIVATE), { code: 3 }))).toBe(
      'Error, exit code 3',
    );
    expect(
      describeFailure(new TypeError('fetch failed', { cause: { code: 'ECONNREFUSED' } })),
    ).toBe('TypeError, code ECONNREFUSED');
  });

  it('are never handed an error’s own message', () => {
    const root = new URL('../', import.meta.url);
    // Sign-in failures: raised by this adapter or by `jose`, before any content is read.
    // The policy file: read once at start-up.
    const allowed = ['authn/authentication.service.ts', 'authz/policy-engine.service.ts'];
    const offenders = readdirSync(root, { recursive: true, encoding: 'utf8' }).filter(
      (file) =>
        file.endsWith('.ts') &&
        !file.endsWith('.test.ts') &&
        !allowed.includes(file) &&
        /logger\.\w+\([^;]*(?:\.message|\.stack|\.stderr|String\(error\)|\berror[,)}])/u.test(
          readFileSync(new URL(file, root), 'utf8').replace(/describeFailure\(error\)/gu, ''),
        ),
    );
    expect(offenders).toEqual([]);
  });
});
