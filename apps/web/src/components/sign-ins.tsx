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
  read_only: 'Nothing was added. Sign in with your personal sign-in to add another.',
  signed_out: 'Nothing was added, because you were no longer signed in here. Try again.',
};

const day = (at: string) => new Date(at).toLocaleDateString(undefined, { dateStyle: 'medium' });

export function SignIns() {
  const [view, setView] = useState<SignInsView | null>(null);
  const [removing, setRemoving] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [personal, setPersonal] = useState<'new' | 'current' | null>(null);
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

  const mayChange = view !== null && view.confirmed && !view.readOnly;

  return (
    <section aria-labelledby="sign-ins-heading" className="space-y-3">
      <h2 id="sign-ins-heading" className="text-lg font-semibold">
        How I sign in
      </h2>
      <Card className="space-y-4 text-sm">
        <p className="text-[var(--color-ink-muted)]">
          Have a personal sign-in that will stay yours whoever you work for. If you lose the other,
          or leave the job it came with, you can still open your account, and only your personal
          sign-in can change these settings.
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
                      {(signIn.personal || signIn.notified) && (
                        <p>
                          {[
                            signIn.personal && 'Personal sign-in',
                            signIn.notified && 'Witness writes to you here',
                          ]
                            .filter(Boolean)
                            .join('. ')}
                        </p>
                      )}
                    </div>
                    {mayChange && removing !== signIn.id && (
                      <div className="flex flex-wrap gap-2">
                        {!signIn.notified && signIn.email !== null && (
                          <Button
                            disabled={busy}
                            onClick={() =>
                              void attempt(async () => {
                                setView(await authApi.setNotified(signIn.id));
                              })
                            }
                            aria-label={`Write to me at ${nameOf(signIn)}`}
                          >
                            Write to me here
                          </Button>
                        )}
                        {!signIn.current && (
                          <Button
                            disabled={busy}
                            onClick={() => setRemoving(signIn.id)}
                            aria-label={`Remove ${nameOf(signIn)}`}
                          >
                            Remove
                          </Button>
                        )}
                      </div>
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
                        but here. Witness will stop writing to that address, after one message there
                        to say that something changed. If your organisations saw that address, they
                        will see none.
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
            {view.readOnly ? (
              <p>To change any of this, sign in with your personal sign-in.</p>
            ) : view.confirmed ? (
              <div className="space-y-3">
                {view.signIns.length > 1 && (
                  <p className="text-[var(--color-ink-muted)]">
                    To remove the one you are using, sign in with another personal one first.
                  </p>
                )}
                <fieldset className="space-y-1">
                  <legend className="font-medium">
                    Which one will stay yours, whoever you work for?
                  </legend>
                  {(
                    [
                      ['new', 'The one I am adding'],
                      ['current', 'The one I am using now'],
                    ] as const
                  ).map(([value, label]) => (
                    <label key={value} className="flex items-center gap-2">
                      <input
                        type="radio"
                        name="personal"
                        checked={personal === value}
                        onChange={() => setPersonal(value)}
                      />
                      {label}
                    </label>
                  ))}
                </fieldset>
                <p>
                  On the next page, choose “Restart login”, then sign in with the other address or
                  register it.
                </p>
                <Button
                  disabled={busy || personal === null}
                  onClick={() => {
                    if (personal === null) return;
                    void attempt(async () => {
                      const { redirectUrl } = await authApi.addSignIn({ personal });
                      window.location.assign(redirectUrl);
                    });
                  }}
                >
                  Add a sign-in
                </Button>
              </div>
            ) : (
              <p>
                <a href={authApi.confirmUrl('/profile')} className="underline">
                  Confirm it is you
                </a>{' '}
                with your password to change any of this.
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
