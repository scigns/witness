import { describe, expect, it } from 'vitest';

import { visibleDetail } from './audit-detail.js';

const captured = {
  action: 'evidence.captured',
  metadata: { sourceParticipantId: 'p', consentBasis: 'participation', reviewStatus: 'draft' },
};
const linked = {
  action: 'session_participant.linked_user_changed',
  metadata: { from: '', to: 'account' },
};

describe('visibleDetail', () => {
  it('never says who gave evidence, even to someone who manages participants', () => {
    expect(visibleDetail(captured)).toEqual({ reviewStatus: 'draft' });
    expect(visibleDetail(captured, true)).toEqual({
      consentBasis: 'participation',
      reviewStatus: 'draft',
    });
  });

  it('shows which account a participant is only to someone who manages participants', () => {
    expect(visibleDetail(linked)).toEqual({});
    expect(visibleDetail(linked, true)).toEqual({ from: '', to: 'account' });
  });

  it.each([
    'evidence.withdrawn',
    'session_participant.withdrawn',
    'participant_consent_record.withdrawn',
  ])('keeps the reason for %s to those who manage it', (action) => {
    const event = { action, metadata: { from: 'draft', reason: 'private' } };
    expect(visibleDetail(event)).toEqual({ from: 'draft' });
    expect(visibleDetail(event, true)).toEqual({ from: 'draft', reason: 'private' });
  });

  it('leaves other reasons, and the stored event, as they are', () => {
    const rejected = { action: 'evidence.rejected', metadata: { reason: 'Duplicate' } };
    expect(visibleDetail(rejected)).toEqual({ reason: 'Duplicate' });
    visibleDetail(captured);
    expect(captured.metadata).toHaveProperty('sourceParticipantId', 'p');
    expect(visibleDetail({ action: 'evidence.updated', metadata: null })).toEqual({});
  });
});
