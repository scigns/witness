import { describe, expect, it } from 'vitest';

import type { Actor } from './actor.js';
import { toActorId } from './ids.js';
import {
  changeRetentionPeriod,
  eraseRetainedItem,
  nextCleanupAttempt,
  placeRetentionHold,
  releaseRetentionHold,
  retentionCutoff,
} from './retention.js';

const person: Actor = {
  id: toActorId('00000000-0000-4000-8000-000000000001'),
  kind: 'human',
  displayName: 'Ana',
};
const place = { workspaceId: 'w', erasureId: 'e' };
const machine: Actor = { ...person, kind: 'ai_model' };

describe('retention period', () => {
  it('records what it was and what it became', () => {
    expect(changeRetentionPeriod(null, 24, person)).toMatchObject({
      action: 'workspace.retention_period_changed',
      metadata: { fromMonths: 'none', toMonths: '24' },
    });
    expect(changeRetentionPeriod(24, null, person)?.metadata).toEqual({
      fromMonths: '24',
      toMonths: 'none',
    });
    expect(changeRetentionPeriod(24, 24, person)).toBeNull();
  });

  it.each([0, -1, 1.5, 1201, Number.NaN])('refuses %s months', (months) => {
    expect(() => changeRetentionPeriod(null, months, person)).toThrow(/whole number of months/u);
  });

  it.each([
    ['2026-12-25T10:00:00.000Z', 12, '2025-12-25T10:00:00.000Z'],
    ['2026-03-31T10:00:00.000Z', 1, '2026-02-28T10:00:00.000Z'],
    ['2024-02-29T10:00:00.000Z', 12, '2023-02-28T10:00:00.000Z'],
    ['2026-01-15T10:00:00.000Z', 1, '2025-12-15T10:00:00.000Z'],
  ])('from %s, %i months back is %s', (now, months, cutoff) => {
    expect(retentionCutoff(new Date(now), months).toISOString()).toBe(cutoff);
  });
});

describe('retention hold', () => {
  it('needs a reason, and keeps it out of the audit trail', () => {
    const { reason, event } = placeRetentionHold('record', '  Under appeal ', person);
    expect(reason).toBe('Under appeal');
    expect(event).toMatchObject({ action: 'record.retention_hold_placed', metadata: {} });
    expect(() => placeRetentionHold('record', '  ', person)).toThrow(/needs a reason/u);
  });

  it('is a decision only a person can make', () => {
    expect(() => changeRetentionPeriod(null, 24, machine)).toThrow();
    expect(() => placeRetentionHold('record', 'Why', machine)).toThrow();
    expect(() => releaseRetentionHold('record', machine)).toThrow();
    expect(() => eraseRetainedItem('record', place, {}, machine)).toThrow();
    // Unless it only repeats what a person decided, and says which that was.
    const repeats = { planDigest: 'd', confirmedAt: '2026-12-25T00:00:00.000Z' };
    expect(eraseRetainedItem('record', place, {}, machine, repeats).metadata).toMatchObject({
      repeatsPlanDigest: 'd',
    });
  });
});

describe('erasing an item', () => {
  it('leaves where it was and how much went with it', () => {
    expect(eraseRetainedItem('co_design_session', place, { Evidence: 3 }, person)).toMatchObject({
      action: 'co_design_session.erased',
      metadata: { ...place, Evidence: '3' },
    });
  });

  it('tries what is left again, less often each time, and never stops', () => {
    const now = new Date('2026-12-25T00:00:00.000Z');
    const minutes = [0, 1, 5, 9, 1000].map(
      (failures) => (nextCleanupAttempt(now, failures).getTime() - now.getTime()) / 60_000,
    );
    expect(minutes).toEqual([1, 2, 32, 360, 360]);
  });
});
