import { afterEach, describe, expect, it, vi } from 'vitest';

import { StructuredLogger } from './structured-logger.js';

describe('StructuredLogger', () => {
  afterEach(() => vi.restoreAllMocks());

  it('keeps the constraint a database refused on, and drops the row it quotes', () => {
    const lines: string[] = [];
    vi.spyOn(process.stderr, 'write').mockImplementation((line) => {
      lines.push(String(line));
      return true;
    });
    const logger = new StructuredLogger(['error'], {
      service: 'test',
      version: '0',
      buildId: 'b',
      profile: 'pilot',
    });
    const message =
      'violates check constraint "evidence_check", detail: Some("Failing row contains (id, what (she) said).")';
    logger.error(message, `Error: ${message}\n    at save (evidence.ts:1:1)`, 'Evidence');
    logger.error('duplicate key: Key (email)=(ana@example.org) already exists.', 'Users');

    const text = lines.join('');
    expect(text).toContain('evidence_check');
    expect(text).toContain('at save (evidence.ts:1:1)');
    expect(text).not.toMatch(/what|said|ana@/u);
  });
});
