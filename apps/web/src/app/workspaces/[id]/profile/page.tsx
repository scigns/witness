'use client';

/**
 * My profile in this workspace: how the signed-in person is represented here
 * and nowhere else. It never changes who they are or what they may do, and
 * the page says so, because a "display name" field invites the assumption.
 */

import { use, useEffect, useState, type FormEvent } from 'react';

import type { WorkspaceProfileDetailsView, WorkspaceProfileView } from '@witness/contracts';

import { Button, Card, ErrorNotice, RoleBadge } from '@/components/ui';
import { api, ApiError } from '@/lib/api';
import { useSession } from '@/lib/session';
import { useWorkspaceContext } from '@/lib/workspace-context';

type Field = keyof WorkspaceProfileDetailsView;

interface FieldSpec {
  field: Field;
  label: string;
  max: number;
  hint?: string;
  long?: boolean;
}

/** Exactly what `WorkspaceProfileListingView` returns to the member lists. */
const SHOWN: FieldSpec[] = [
  {
    field: 'displayName',
    label: 'Name to use here',
    max: 200,
    hint: 'Your account name is always shown beside it.',
  },
  { field: 'title', label: 'Title', max: 200 },
  { field: 'department', label: 'Department', max: 200 },
  { field: 'affiliation', label: 'Affiliation', max: 300 },
];

const PRIVATE: FieldSpec[] = [
  { field: 'responsibility', label: 'Your responsibility here', max: 1000, long: true },
  { field: 'qualifications', label: 'Relevant qualifications', max: 1000, long: true },
  { field: 'contact', label: 'Contact details for this workspace', max: 320 },
];

const INPUT =
  'w-full rounded border border-[var(--color-line)] bg-[var(--color-paper)] px-3 py-2 text-sm';

export default function WorkspaceProfilePage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = use(params);
  // Keyed so that switching workspace discards the form, never carrying what
  // was typed about one institution into another.
  return <ProfileForm key={id} workspaceId={id} />;
}

function ProfileForm({ workspaceId }: { workspaceId: string }) {
  const { user, ready } = useSession();
  const { active } = useWorkspaceContext();
  const [profile, setProfile] = useState<WorkspaceProfileView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);

  useEffect(() => {
    if (!ready) return;
    let cancelled = false;
    api
      .getWorkspaceProfile(workspaceId, user)
      .then((loaded) => !cancelled && setProfile(loaded))
      .catch((caught: unknown) => {
        if (cancelled) return;
        setError(caught instanceof ApiError ? caught.message : 'Something went wrong.');
      });
    return () => {
      cancelled = true;
    };
  }, [ready, user, workspaceId]);

  const save = async (event: FormEvent) => {
    event.preventDefault();
    if (profile === null) return;
    setSaving(true);
    setSaved(false);
    try {
      const { workspaceId: _id, accountDisplayName: _name, ...details } = profile;
      setProfile(await api.updateWorkspaceProfile(workspaceId, details, user));
      setSaved(true);
      setError(null);
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.message : 'Something went wrong.');
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="max-w-2xl space-y-6">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight">My profile here</h1>
        <p className="mt-1 text-[var(--color-ink-muted)]">
          How you are represented in {active?.name ?? 'this workspace'}. Your other workspaces do
          not see it. It does not change your role, and no one has checked it.
        </p>
      </div>

      {error !== null && <ErrorNotice message={error} />}

      {profile === null ? (
        error === null && (
          <p role="status" className="text-[var(--color-ink-muted)]">
            Loading…
          </p>
        )
      ) : (
        <Card>
          <form className="space-y-4" onSubmit={(event) => void save(event)}>
            <p className="text-sm">
              Signed in as <strong>{profile.accountDisplayName}</strong>
            </p>
            <p className="flex flex-wrap items-center gap-2 text-sm">
              Role assigned to you here <RoleBadge role={active?.role ?? null} />
            </p>
            {[
              {
                heading: 'Shown to administrators',
                note: 'People who administer this workspace or its organisation see these in the member lists while you have access, marked as your own description.',
                fields: SHOWN,
              },
              {
                heading: 'Only you see these',
                note: 'No page in Witness shows these to anyone else.',
                fields: PRIVATE,
              },
            ].map(({ heading, note, fields }) => (
              <fieldset
                key={heading}
                className="space-y-4 border-t border-[var(--color-line)] pt-4"
              >
                <legend className="float-left w-full font-medium">{heading}</legend>
                <p className="clear-both text-sm text-[var(--color-ink-muted)]">{note}</p>
                {fields.map(({ field, label, max, hint, long }) => {
                  const props = {
                    id: `profile-${field}`,
                    maxLength: max,
                    value: profile[field] ?? '',
                    className: INPUT,
                    ...(hint === undefined ? {} : { 'aria-describedby': `profile-${field}-hint` }),
                    onChange: (event: { target: { value: string } }) => {
                      setSaved(false);
                      setProfile({ ...profile, [field]: event.target.value });
                    },
                  };
                  return (
                    <div key={field}>
                      <label htmlFor={props.id} className="mb-1 block text-sm font-medium">
                        {label}
                      </label>
                      {long === true ? <textarea rows={3} {...props} /> : <input {...props} />}
                      {hint !== undefined && (
                        <p
                          id={`profile-${field}-hint`}
                          className="mt-1 text-xs text-[var(--color-ink-muted)]"
                        >
                          {hint}
                        </p>
                      )}
                    </div>
                  );
                })}
              </fieldset>
            ))}
            <div className="flex items-center gap-3">
              <Button type="submit" variant="primary" disabled={saving}>
                {saving ? 'Saving…' : 'Save'}
              </Button>
              <span role="status" className="text-sm">
                {saved ? 'Saved.' : ''}
              </span>
            </div>
          </form>
        </Card>
      )}
    </div>
  );
}
