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
import { DataDownload } from '@/components/data-download';
import { OwnRetentionControl } from '@/components/retention-control';
import { SignIns } from '@/components/sign-ins';
import { Avatar, Button, Card, ErrorNotice } from '@/components/ui';

export default function ProfilePage() {
  const { status, currentUser, refresh } = useAuth();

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

  const lapsed = currentUser.personalAccess === 'verify_personal_address';
  const lost = currentUser.personalAccess === 'personal_sign_in_lost';
  const limited = lapsed || lost || currentUser.personalAccess === 'use_personal_sign_in';
  const hasPersonalWorkspace = currentUser.workspaces.some((w) => w.personal);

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
            readOnly={limited}
            value={bio}
            onChange={(event) => setBio(event.target.value)}
            placeholder="Your background, what you care about, what perspective you bring…"
            className="w-full rounded border border-[var(--color-line)] bg-[var(--color-paper)] px-3 py-2"
          />
        </div>

        <div className="flex items-center gap-3">
          <Button variant="primary" disabled={saving || limited} onClick={() => void save()}>
            {saving ? 'Saving…' : 'Save'}
          </Button>
          {limited && (
            <span className="text-sm">
              {lapsed
                ? 'Give your personal sign-in a separate, verified address to change this.'
                : lost
                  ? 'You can change this again once your sign-ins have been reviewed.'
                  : 'Sign in with your personal sign-in to change this.'}
            </span>
          )}
          {saved && <span className="text-sm text-emerald-700 dark:text-emerald-400">Saved.</span>}
        </div>
      </Card>

      <SignIns onPersonal={() => void refresh()} />
      {currentUser.personalAccess === 'open' ? (
        <>
          <PersonalDataExport hasPersonalWorkspace={hasPersonalWorkspace} />
          {hasPersonalWorkspace && <OwnRetentionControl />}
        </>
      ) : (
        <section aria-labelledby="private-heading" className="space-y-3">
          <h2 id="private-heading" className="text-lg font-semibold">
            My private data
          </h2>
          <Card className="text-sm">
            <p>
              {lapsed
                ? 'This is closed because your personal sign-in has no verified address separate from your work. Give it one where you manage that sign-in, verify it, then sign in again. Nothing has been deleted.'
                : lost
                  ? 'This is closed because your personal sign-in was lost when Witness was restored from a backup. It stays closed, also to your work sign-ins, until that has been reviewed. Nothing has been deleted. Contact support@buildwithwitness.com.'
                  : limited
                    ? 'Sign in with your personal sign-in to open your personal workspace, or to download or delete what is yours.'
                    : 'Set up a personal sign-in above to open or create a personal workspace, or to download or delete what is yours. Anything already there is kept.'}
            </p>
          </Card>
        </section>
      )}
    </div>
  );
}

function PersonalDataExport({ hasPersonalWorkspace }: { hasPersonalWorkspace: boolean }) {
  return (
    <DataDownload
      title="Download my data"
      filename="witness-my-data"
      fetchCopy={authApi.exportPersonalData}
    >
      <p>
        One ZIP file with your account, memberships and workspace profiles
        {hasPersonalWorkspace
          ? ', and everything in your personal workspace with its files and history'
          : ''}
        . Your organisations’ content is not included, even what you contributed. Ask them for that.
        Of items you have deleted, only the history is included.
      </p>
      {hasPersonalWorkspace && (
        <p>
          What participants told you is included only while they agree to its use. This copy is for
          your own records: quoting or publishing from it needs their consent for that.
        </p>
      )}
      <p>The file is not encrypted. Keep it somewhere only you can open.</p>
    </DataDownload>
  );
}
