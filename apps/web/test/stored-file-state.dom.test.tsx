// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';

import { canOpen, StoredFileNotice } from '@/components/stored-file-state';

describe('a stored file after a recovery', () => {
  afterEach(cleanup);

  it.each([
    ['missing', 'has not been recovered'],
    ['altered', 'has not been recovered'],
    ['unverified', 'has not been checked yet'],
  ] as const)('that is %s is never shown as recovered', (state, words) => {
    render(<StoredFileNotice state={state} />);
    expect(screen.getByRole('status').textContent).toContain(words);
  });

  it('says nothing about one that is there, or where there is none', () => {
    const { container } = render(
      <>
        <StoredFileNotice state="available" />
        <StoredFileNotice state={null} />
      </>,
    );
    expect(container.textContent).toBe('');
  });

  it('offers to open only what can be opened', () => {
    expect((['available', 'unverified', 'missing', 'altered', null] as const).map(canOpen)).toEqual(
      [true, true, false, false, true],
    );
  });
});
