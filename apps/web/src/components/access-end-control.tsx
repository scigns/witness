'use client';

import { useState, type FormEvent } from 'react';

import type { WorkspaceMembershipView } from '@witness/contracts';

import { endOfAccessFromDay, lastDayInputValue } from '@/lib/access-end-date';
import { Button } from './ui';

/** Lets an administrator set, extend or remove the last day of one person's access. */
export function AccessEndControl({
  membership,
  busy,
  onChange,
}: {
  membership: WorkspaceMembershipView;
  busy: boolean;
  onChange: (expiresAt: string | null) => void;
}) {
  const saved = membership.expiresAt === null ? '' : lastDayInputValue(membership.expiresAt);
  const [day, setDay] = useState(saved);
  const inputId = `access-end-${membership.id}`;

  if (membership.state === 'revoked') {
    return <span className="text-[var(--color-ink-muted)]">Revoked</span>;
  }

  const submit = (event: FormEvent) => {
    event.preventDefault();
    onChange(day === '' ? null : endOfAccessFromDay(day));
  };

  return (
    <form onSubmit={submit} className="space-y-1">
      <label htmlFor={inputId} className="sr-only">
        Last day of access for {membership.userDisplayName}
      </label>
      <div className="flex flex-wrap items-center gap-2">
        <input
          id={inputId}
          type="date"
          value={day}
          onChange={(event) => setDay(event.target.value)}
          className="rounded border border-[var(--color-line)] bg-[var(--color-paper)] px-2 py-1"
        />
        {day !== saved && (
          <Button type="submit" disabled={busy}>
            {day === '' ? 'Remove end date' : 'Save'}
          </Button>
        )}
      </div>
      {membership.expired ? (
        <p className="text-xs font-medium">Access has ended</p>
      ) : saved === '' ? (
        <p className="text-xs text-[var(--color-ink-muted)]">No end date</p>
      ) : null}
    </form>
  );
}
