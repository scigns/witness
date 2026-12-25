import { describe, expect, it } from 'vitest';

import { describeFailure } from './safe-error.js';

const PRIVATE = 'PRIVATE-MARKER';

describe('describeFailure', () => {
  it.each([
    ['23514', 'Error, code 23514'],
    [
      'Neo.ClientError.Schema.ConstraintValidationFailed',
      'Error, code Neo.ClientError.Schema.ConstraintValidationFailed',
    ],
    [`a sentence with ${PRIVATE}`, 'Error'],
  ])('keeps a code and where it failed, and nothing that was quoted (%s)', (code, first) => {
    const error = Object.assign(
      new Error(`refused {name: "${PRIVATE}"}\n    at ${PRIVATE} (x.ts:1:1)\n${PRIVATE}`),
      { code, detail: `Failing row contains (${PRIVATE})` },
    );
    const text = describeFailure(error);
    expect(text.split('\n')[0]).toBe(first);
    expect(text).toContain('safe-error.test.ts');
    expect(text).not.toContain(PRIVATE);
  });

  it('says nothing about a thrown value that is not an error', () => {
    expect(describeFailure(PRIVATE)).toBe('Error');
  });
});
