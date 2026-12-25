'use client';

/**
 * My profile — a person editing their own "what I bring to this
 * conversation" (Client-Ready Experience overhaul, Phase 5). Deliberately
 * narrow: only `bio` is editable here. Name and email stay
 * administrator-managed identity fields (Milestone 1.1); this page never
 * offers to change them, so it cannot imply it can.
 */

import { useEffect, useState } from 'react';

import { ApiError, authApi } from '@/lib/api';
import { useAuth } from '@/lib/auth';
import { Avatar, Button, Card, ErrorNotice } from '@/components/ui';

export default function ProfilePage() {
  const { status, currentUser } = useAuth();

  const [bio, setBio] = useState('');
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setBio(currentUser?.bio ?? '');
  }, [currentUser]);

  if (status === 'loading') {
    return (
      <p role="status" className="text-[var(--color-ink-muted)]">
        Loading…
      </p>
    );
  }

  if (status !== 'authenticated' || currentUser === null) {
    return <ErrorNotice message="Sign in to see your profile." />;
  }

  const save = async () => {
    setSaving(true);
    setSaved(false);
    try {
      await authApi.updateProfile({ bio: bio.trim() === '' ? null : bio.trim() });
      setSaved(true);
      setError(null);
      // `useAuth`'s CurrentUserView is only refetched on mount — reload so
      // the bio shown everywhere else (People directory, this page on a
      // future visit) reflects what was just saved, not a stale copy.
      setTimeout(() => window.location.reload(), 600);
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.message : 'Something went wrong.');
      setSaving(false);
    }
  };

  return (
    <div className="max-w-2xl space-y-6">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight">My profile</h1>
        <p className="mt-1 text-[var(--color-ink-muted)]">
          What people across your programs see about you.
        </p>
      </div>

      {error !== null && <ErrorNotice message={error} />}

      <Card className="space-y-4">
        <div className="flex items-center gap-4">
          <Avatar name={currentUser.displayName} size="lg" />
          <div>
            <p className="text-lg font-medium">{currentUser.displayName}</p>
            <p className="text-sm text-[var(--color-ink-muted)]">{currentUser.email}</p>
          </div>
        </div>

        <div>
          <label htmlFor="bio" className="mb-1 block text-sm font-medium">
            What you bring to these conversations
          </label>
          <p className="mb-2 text-xs text-[var(--color-ink-muted)]">
            Shown on your profile in every program you take part in. You decide what to share here —
            leave it blank if you&rsquo;d rather not.
          </p>
          <textarea
            id="bio"
            rows={4}
            maxLength={1000}
            value={bio}
            onChange={(event) => setBio(event.target.value)}
            placeholder="Your background, what you care about, what perspective you bring…"
            className="w-full rounded border border-[var(--color-line)] bg-[var(--color-paper)] px-3 py-2"
          />
        </div>

        <div className="flex items-center gap-3">
          <Button variant="primary" disabled={saving} onClick={() => void save()}>
            {saving ? 'Saving…' : 'Save'}
          </Button>
          {saved && <span className="text-sm text-emerald-700 dark:text-emerald-400">Saved.</span>}
        </div>
      </Card>

      <PersonalDataExport hasPersonalWorkspace={currentUser.workspaces.some((w) => w.personal)} />
    </div>
  );
}

function PersonalDataExport({ hasPersonalWorkspace }: { hasPersonalWorkspace: boolean }) {
  const [state, setState] = useState<'idle' | 'preparing' | 'done'>('idle');
  const [error, setError] = useState<string | null>(null);

  const download = async () => {
    setState('preparing');
    setError(null);
    try {
      const url = URL.createObjectURL(await authApi.exportPersonalData());
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = `witness-my-data-${new Date().toISOString().slice(0, 10)}.zip`;
      document.body.append(anchor);
      anchor.click();
      anchor.remove();
      // Chromium reads the URL after this task, so it must outlive it.
      setTimeout(() => URL.revokeObjectURL(url), 0);
      setState('done');
    } catch (caught) {
      setError(
        caught instanceof ApiError
          ? caught.message
          : 'The download stopped before it finished. Nothing was saved. Try again.',
      );
      setState('idle');
    }
  };

  return (
    <Card className="space-y-3">
      <h2 className="text-lg font-semibold">Download my data</h2>
      <p className="text-sm text-[var(--color-ink-muted)]">
        One ZIP file with your account, memberships and workspace profiles
        {hasPersonalWorkspace
          ? ', and everything in your personal workspace with its files and history'
          : ''}
        . Your organisations’ content is not included, even what you contributed. Ask them for that.
        Nor, for now, is the history of items you have deleted.
      </p>
      {hasPersonalWorkspace && (
        <p className="text-sm text-[var(--color-ink-muted)]">
          What participants told you is included only while they agree to its use. This copy is for
          your own records: quoting or publishing from it needs their consent for that.
        </p>
      )}
      <p className="text-sm text-[var(--color-ink-muted)]">
        The file is not encrypted. Keep it somewhere only you can open.
      </p>
      {error !== null && <ErrorNotice message={error} />}
      <div className="flex flex-wrap items-center gap-3">
        <Button
          variant="secondary"
          disabled={state === 'preparing'}
          onClick={() => void download()}
        >
          {state === 'preparing' ? 'Preparing…' : 'Download my data'}
        </Button>
        <span role="status" className="text-sm text-[var(--color-ink-muted)]">
          {state === 'done' && 'Your copy has been downloaded.'}
        </span>
      </div>
    </Card>
  );
}
