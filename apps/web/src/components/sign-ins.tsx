'use client';

/** The ways someone can sign in to their account, so that losing one is not losing it. */

import { useEffect, useState } from 'react';

import type { SignInsView, SignInView } from '@witness/contracts';

import { ApiError, authApi } from '@/lib/api';
import { Button, Card, ErrorNotice } from './ui';

/** What came of adding one, as the address the browser returns to says it. */
const PROBLEMS: Record<string, string> = {
  already_yours:
    'That is a sign-in you already have. To add another, choose “Restart login” on the sign-in page and use a different address.',
  taken: 'That address belongs to another Witness account or invitation, so it was not added.',
  unverified: 'That address has not been verified yet. Verify it from the email, then try again.',
  not_confirmed: 'Nothing was added, because the password was not asked for. Try again.',
  signed_out: 'Nothing was added, because you were no longer signed in here. Try again.',
};

const day = (at: string) => new Date(at).toLocaleDateString(undefined, { dateStyle: 'medium' });

export function SignIns() {
  const [view, setView] = useState<SignInsView | null>(null);
  const [removing, setRemoving] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [added, setAdded] = useState(false);

  useEffect(() => {
    const result = new URLSearchParams(window.location.search).get('signIn');
    if (result !== null) {
      setAdded(result === 'added');
      setError(PROBLEMS[result] ?? null);
      window.history.replaceState(null, '', window.location.pathname);
    }
    let cancelled = false;
    authApi
      .signIns()
      .then((loaded) => {
        if (!cancelled) setView(loaded);
      })
      .catch((caught: unknown) => {
        if (!cancelled) setError(messageOf(caught));
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const attempt = async (request: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    setAdded(false);
    try {
      await request();
    } catch (caught) {
      setError(messageOf(caught));
      // It may have been too long since they confirmed it was them.
      setView((now) =>
        now !== null && caught instanceof ApiError && caught.code === 'CONFIRM_IT_IS_YOU'
          ? { ...now, confirmed: false }
          : now,
      );
    } finally {
      setBusy(false);
    }
  };

  const remove = (id: string) =>
    attempt(async () => {
      setView(await authApi.removeSignIn(id));
      setRemoving(null);
    });

  return (
    <section aria-labelledby="sign-ins-heading" className="space-y-3">
      <h2 id="sign-ins-heading" className="text-lg font-semibold">
        How I sign in
      </h2>
      <Card className="space-y-4 text-sm">
        <p className="text-[var(--color-ink-muted)]">
          Add a second address that you will keep, such as a personal one. If you lose the first, or
          leave the job it came with, you can still open your account.
        </p>
        {added && <p role="status">Your new sign-in was added.</p>}
        {error !== null && <ErrorNotice message={error} />}
        {view !== null && (
          <>
            {view.signIns.length === 1 && (
              <p>You have one sign-in. If you lose it, nobody can open your account for you yet.</p>
            )}
            <ul className="space-y-3">
              {view.signIns.map((signIn) => (
                <li key={signIn.id} className="space-y-2">
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div>
                      <p className="font-medium break-all">{nameOf(signIn)}</p>
                      <p className="text-[var(--color-ink-muted)]">
                        Added {day(signIn.addedAt)}
                        {signIn.lastUsedAt !== null && `, last used ${day(signIn.lastUsedAt)}`}
                        {signIn.current && '. You are using it now.'}
                      </p>
                    </div>
                    {view.confirmed && !signIn.current && removing !== signIn.id && (
                      <Button
                        disabled={busy}
                        onClick={() => setRemoving(signIn.id)}
                        aria-label={`Remove ${nameOf(signIn)}`}
                      >
                        Remove
                      </Button>
                    )}
                  </div>
                  {removing === signIn.id && (
                    <div
                      role="group"
                      aria-label={`Confirm removing ${nameOf(signIn)}`}
                      className="space-y-2"
                    >
                      <p>
                        It will no longer open your account, and you will be signed out everywhere
                        but here. Witness still sends email to the address at the top of this page.
                      </p>
                      <div className="flex flex-wrap gap-2">
                        <Button
                          variant="danger"
                          disabled={busy}
                          onClick={() => void remove(signIn.id)}
                        >
                          Remove sign-in
                        </Button>
                        <Button onClick={() => setRemoving(null)}>Cancel</Button>
                      </div>
                    </div>
                  )}
                </li>
              ))}
            </ul>
            {view.signIns.length > 1 && (
              <p className="text-[var(--color-ink-muted)]">
                To remove the one you are using, sign in with the other first.
              </p>
            )}
            {view.confirmed ? (
              <div className="space-y-2">
                <p>
                  On the next page, choose “Restart login”, then sign in with the other address or
                  register it.
                </p>
                <Button
                  disabled={busy}
                  onClick={() =>
                    void attempt(async () => {
                      window.location.assign((await authApi.addSignIn()).redirectUrl);
                    })
                  }
                >
                  Add a sign-in
                </Button>
              </div>
            ) : (
              <p>
                <a href={authApi.confirmUrl('/profile')} className="underline">
                  Confirm it is you
                </a>{' '}
                with your password to add or remove one.
              </p>
            )}
          </>
        )}
      </Card>
    </section>
  );
}

function nameOf(signIn: SignInView): string {
  return signIn.email ?? 'Sign-in with no address recorded';
}

function messageOf(caught: unknown): string {
  return caught instanceof ApiError ? caught.message : 'Something went wrong. Reload the page.';
}
