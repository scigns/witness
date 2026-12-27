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
  retired:
    'That sign-in was removed from an account, so it cannot be used again, even on the same account. Use a different one.',
  not_separate:
    'That address was not added, because it is not separate from your work: an organisation invited it, or it is in the same mailbox or at the same organisation as a work address of yours. Use a personal address from another provider.',
  work_sign_in:
    'Nothing was added. An organisation provided the sign-in you are using, so it stays a work one. Add a personal one instead.',
  unverified: 'That address has not been verified yet. Verify it from the email, then try again.',
  not_confirmed: 'Nothing was added, because the password was not asked for. Try again.',
  read_only: 'Nothing was added. Sign in with your personal sign-in to add another.',
  not_final:
    'Your new sign-in was added and works now, but Witness could not confirm yet that this is recorded outside its server. Look again in a few minutes before you rely on it.',
  signed_out: 'Nothing was added, because you were no longer signed in here. Try again.',
};

const day = (at: string) => new Date(at).toLocaleDateString(undefined, { dateStyle: 'medium' });

/** `onPersonal` is told once there is a personal sign-in, since it opens more than this. */
export function SignIns({ onPersonal }: { onPersonal?: () => void }) {
  const [view, setView] = useState<SignInsView | null>(null);
  const [removing, setRemoving] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [personal, setPersonal] = useState<'new' | 'current' | null>(null);
  const [mineAlone, setMineAlone] = useState(false);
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

  const hasPersonal = view !== null && (view.readOnly || view.signIns.some((s) => s.personal));
  const chosen = view?.mayAddWork === false ? 'new' : personal;
  const mayChange = view !== null && view.confirmed && !view.readOnly;

  return (
    <section aria-labelledby="sign-ins-heading" className="space-y-3">
      <h2 id="sign-ins-heading" className="text-lg font-semibold">
        How I sign in
      </h2>
      <Card className="space-y-4 text-sm">
        <p className="text-[var(--color-ink-muted)]">
          Have a personal sign-in: one that you alone control, whoever you work for. Only it opens
          your personal workspace, downloads or deletes what is yours, and changes these settings.
          If you leave a job, you can still open your account.
        </p>
        {view !== null && !hasPersonal && (
          <div role="note" className="rounded border border-[var(--color-line)] p-3">
            <p className="font-medium">You have no personal sign-in yet</p>
            <p>
              Whoever runs the mailbox you sign in with, such as an employer, can reset its password
              and open your account as you. Until you set up a personal sign-in, anything in your
              personal workspace is kept but stays closed. Do it while you still control the one you
              have: Witness cannot tell who is using it.
            </p>
          </div>
        )}
        {added && <p role="status">Your new sign-in was added.</p>}
        {error !== null && <ErrorNotice message={error} />}
        {view !== null && (
          <>
            {view.signIns.length === 1 && !view.readOnly && (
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
                      {(signIn.personal ||
                        signIn.institutional ||
                        signIn.notified ||
                        !signIn.emailConfirmed) && (
                        <p>
                          {[
                            signIn.personal && 'Personal sign-in',
                            signIn.institutional && 'Work sign-in, provided by an organisation',
                            !signIn.emailConfirmed &&
                              'Address not verified, so Witness does not write to it',
                            signIn.notified && 'Witness writes to you here',
                          ]
                            .filter(Boolean)
                            .join('. ')}
                        </p>
                      )}
                    </div>
                    {mayChange && removing !== signIn.id && (
                      <div className="flex flex-wrap gap-2">
                        {!signIn.notified && signIn.emailConfirmed && (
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
            {!view.readOnly && !view.signIns.some((signIn) => signIn.notified) && (
              <p>
                Witness sends you no email at present, because it does not know which of your
                addresses you want it at. Choose one above.
              </p>
            )}
            {view.readOnly ? (
              <p>
                {view.signIns.some((signIn) => signIn.current && signIn.personal)
                  ? 'Your personal sign-in has no verified address separate from your work now, so it opens nothing private. Give it one where you manage that sign-in, verify it, then sign in again.'
                  : view.personalLost
                    ? 'Your personal sign-in was lost when Witness was restored from a backup. Until that has been reviewed, nothing here can be changed, this sign-in opens only what was given to it, and Witness writes only to an address you chose yourself, if it still has it.'
                    : 'To change any of this, sign in with your personal sign-in.'}
              </p>
            ) : view.confirmed ? (
              <div className="space-y-3">
                {view.mayConfirmPersonal && (
                  <div className="space-y-2">
                    <label className="flex items-start gap-2">
                      <input
                        type="checkbox"
                        className="mt-1"
                        checked={mineAlone}
                        onChange={(event) => setMineAlone(event.target.checked)}
                      />
                      I alone control the sign-in I am using. No employer can read its mailbox or
                      reset its password.
                    </label>
                    <Button
                      disabled={busy || !mineAlone}
                      onClick={() =>
                        void attempt(async () => {
                          setView(await authApi.confirmPersonalSignIn());
                          onPersonal?.();
                        })
                      }
                    >
                      Make it my personal sign-in
                    </Button>
                  </div>
                )}
                {view.signIns.length > 1 && (
                  <p className="text-[var(--color-ink-muted)]">
                    To remove the one you are using, sign in with another personal one first.
                  </p>
                )}
                {view.mayAddWork ? (
                  <fieldset className="space-y-1">
                    <legend className="font-medium">
                      If you add another, which one do you alone control, whoever you work for?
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
                ) : (
                  <p>
                    Add one that you alone control, whoever you work for. Its address has to be
                    separate from your work: another mailbox, and not at an organisation you work
                    with.
                  </p>
                )}
                <p>
                  On the next page, choose “Restart login”, then sign in with the other address or
                  register it.
                </p>
                <Button
                  disabled={busy || chosen === null}
                  onClick={() => {
                    if (chosen === null) return;
                    void attempt(async () => {
                      const { redirectUrl } = await authApi.addSignIn({ personal: chosen });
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
