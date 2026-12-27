import type { StoredFileState } from '@witness/contracts';

const SAID: Readonly<Record<Exclude<StoredFileState, 'available'>, string>> = {
  missing:
    'This file is missing from storage. Its record is here, but the file has not been recovered.',
  altered:
    'This file is not the one that was stored, so it cannot be opened. It has not been recovered.',
  unverified:
    'Witness was recovered from a backup, and this file has not been checked yet. It is compared to its record when you open it.',
};

/** Whether opening it can succeed at all. */
export const canOpen = (state: StoredFileState | null): boolean =>
  state !== 'missing' && state !== 'altered';

/** Says so where a file is not there or not known to be right, and nothing where it is. */
export function StoredFileNotice({ state }: { state: StoredFileState | null }) {
  if (state === null || state === 'available') return null;
  return (
    <p role="status" className="mt-2 rounded border border-[var(--color-line)] p-3 text-sm">
      {SAID[state]}
    </p>
  );
}
