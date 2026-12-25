import { describe, expect, it } from 'vitest';

import { createActor } from './actor.js';
import { toActorId } from './ids.js';
import { EMPTY_WORKSPACE_PROFILE, updateWorkspaceProfile } from './workspace-profile.js';

const actor = createActor({
  id: toActorId('11111111-1111-4111-8111-111111111111'),
  kind: 'human',
  displayName: 'Ana',
});
const scope = { workspaceId: 'w', userId: 'u' };

describe('updateWorkspaceProfile', () => {
  it('trims, clears blanks and leaves omitted fields alone', () => {
    const { profile } = updateWorkspaceProfile(
      { ...EMPTY_WORKSPACE_PROFILE, title: 'Trustee', department: 'Finance' },
      { displayName: '  Ana B. ', department: '  ' },
      scope,
      actor,
    );
    expect(profile).toEqual({
      ...EMPTY_WORKSPACE_PROFILE,
      displayName: 'Ana B.',
      title: 'Trustee',
    });
  });

  it('audits which fields changed, never what they said', () => {
    const { event } = updateWorkspaceProfile(
      EMPTY_WORKSPACE_PROFILE,
      { contact: 'ana@example.test', title: 'Reviewer' },
      scope,
      actor,
    );
    expect(event?.metadata).toEqual({ ...scope, fields: 'title,contact' });
    expect(JSON.stringify(event)).not.toContain('ana@example.test');
  });

  it('records nothing when nothing changed', () => {
    expect(
      updateWorkspaceProfile(EMPTY_WORKSPACE_PROFILE, { title: ' ' }, scope, actor).event,
    ).toBeNull();
  });

  it('refuses a field that is too long', () => {
    expect(() =>
      updateWorkspaceProfile(EMPTY_WORKSPACE_PROFILE, { title: 'x'.repeat(201) }, scope, actor),
    ).toThrow(/title/);
  });
});
