'use client';

/**
 * What a member answers for, shown before their membership is ended and again
 * afterwards while any of their sessions still needs a facilitator. The server
 * says what will be withdrawn and what stays; nothing is worked out here.
 */

import Link from 'next/link';
import { useCallback, useEffect, useRef, useState } from 'react';

import type { OffboardingReview, OrganisationMembershipView } from '@witness/contracts';

import { Button, Card, ErrorNotice } from '@/components/ui';
import { api, ApiError } from '@/lib/api';
import { useSession } from '@/lib/session';

const SESSION_STATUS = { draft: 'Draft', scheduled: 'Scheduled', open: 'Open now' } as const;

export function OffboardingPanel({
  organisationId,
  membership,
  colleagues,
  onEndMembership,
  onClose,
}: {
  organisationId: string;
  membership: OrganisationMembershipView;
  /** Members who could be given this person's sessions. */
  colleagues: readonly OrganisationMembershipView[];
  onEndMembership: () => Promise<void>;
  onClose: () => void;
}) {
  const { user } = useSession();
  const [review, setReview] = useState<OffboardingReview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const heading = useRef<HTMLHeadingElement>(null);
  const name = membership.userDisplayName;
  const ended = membership.state === 'revoked';

  const load = useCallback(
    () => api.getOffboardingReview(organisationId, membership.id, user).then(setReview),
    [organisationId, membership.id, user],
  );

  const attempt = useCallback(async (change: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try {
      await change();
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.message : 'Something went wrong.');
    } finally {
      setBusy(false);
    }
  }, []);

  useEffect(() => {
    heading.current?.focus();
    void attempt(load);
  }, [attempt, load, membership.state]);

  const takeOver = (invitation: OffboardingReview['pendingInvitations'][number]) =>
    attempt(async () => {
      if (invitation.workspaceId === null) {
        await api.takeOverOrganisationInvitation(organisationId, invitation.id, user);
      } else {
        await api.takeOverWorkspaceInvitation(invitation.workspaceId, invitation.id, user);
      }
      await load();
    });

  const giveTo = (
    session: OffboardingReview['sessionsNeedingFacilitator'][number],
    primaryFacilitatorId: string,
  ) =>
    attempt(async () => {
      await api.updateSession(
        session.workspaceId,
        session.id,
        { primaryFacilitatorId, expectedVersion: session.version },
        user,
      );
      await load();
    });

  const stopping = review?.joinLinks.filter((link) => link.outcome === 'withdrawn') ?? [];
  const staying = review?.joinLinks.filter((link) => link.outcome !== 'withdrawn') ?? [];

  return (
    <section aria-labelledby="offboarding-heading">
      <Card className="space-y-5">
        <h2
          id="offboarding-heading"
          ref={heading}
          tabIndex={-1}
          className="text-lg font-semibold focus:outline-none"
        >
          {ended ? `Hand over from ${name}` : `Before you end ${name}’s membership`}
        </h2>

        {error !== null && <ErrorNotice message={error} />}
        {review === null && error === null && (
          <p role="status" className="text-sm text-[var(--color-ink-muted)]">
            Loading…
          </p>
        )}

        {review !== null && (
          <>
            <div>
              <h3 className="mb-2 font-medium">Sessions that need a new facilitator</h3>
              {review.sessionsNeedingFacilitator.length === 0 ? (
                <p className="text-sm text-[var(--color-ink-muted)]">None.</p>
              ) : (
                <ul className="space-y-3 text-sm">
                  {review.sessionsNeedingFacilitator.map((session) => (
                    <li key={session.id} className="flex flex-wrap items-center gap-2">
                      <span className="min-w-0 flex-1 basis-56 break-words">
                        <Link
                          href={`/workspaces/${session.workspaceId}/sessions/${session.id}`}
                          className="font-medium underline"
                        >
                          {session.title}
                        </Link>
                        <span className="block text-xs text-[var(--color-ink-muted)]">
                          {session.workspaceName} · {SESSION_STATUS[session.status]}
                          {session.startAt !== null &&
                            ` · ${new Date(session.startAt).toLocaleString()}`}
                        </span>
                      </span>
                      <select
                        aria-label={`New facilitator for ${session.title}`}
                        value=""
                        disabled={busy}
                        onChange={(event) => void giveTo(session, event.target.value)}
                        className="max-w-full rounded border border-[var(--color-line)] bg-[var(--color-paper)] px-3 py-2"
                      >
                        <option value="">Give to…</option>
                        {colleagues.map((colleague) => (
                          <option key={colleague.userId} value={colleague.userId}>
                            {colleague.userDisplayName}
                          </option>
                        ))}
                      </select>
                    </li>
                  ))}
                </ul>
              )}
            </div>

            {review.pendingInvitations.length > 0 && (
              <div>
                <h3 className="mb-2 font-medium">Pending invitations that will be cancelled</h3>
                <ul className="space-y-3 text-sm">
                  {review.pendingInvitations.map((invitation) => (
                    <li
                      key={`${invitation.kind}-${invitation.id}`}
                      className="flex flex-wrap items-center gap-2"
                    >
                      <span className="min-w-0 flex-1 basis-56 break-words">
                        {invitation.invitedEmail}
                        <span className="block text-xs text-[var(--color-ink-muted)]">
                          {invitation.workspaceName ?? 'This organisation'} · {invitation.role}
                        </span>
                      </span>
                      <Button
                        variant="secondary"
                        disabled={busy}
                        onClick={() => void takeOver(invitation)}
                      >
                        Keep it, in my name
                      </Button>
                    </li>
                  ))}
                </ul>
              </div>
            )}

            {(stopping.length > 0 || staying.length > 0) && (
              <div className="text-sm">
                <h3 className="mb-2 text-base font-medium">Join links</h3>
                <ul className="space-y-1">
                  {stopping.map((link) => (
                    <li key={link.id}>
                      {link.sessionTitle}: <strong>stops working</strong>. Give the session to
                      someone else first to keep it.
                    </li>
                  ))}
                  {staying.map((link) => (
                    <li key={link.id}>
                      {link.sessionTitle}:{' '}
                      {link.outcome === 'usable'
                        ? 'keeps working.'
                        : 'paused while the person responsible is suspended.'}
                    </li>
                  ))}
                </ul>
              </div>
            )}

            {review.captureLinks > 0 && (
              <p className="text-sm">
                {review.captureLinks === 1
                  ? 'Their own participant link in this organisation will stop working.'
                  : `Their ${review.captureLinks} own participant links in this organisation will stop working.`}
              </p>
            )}

            <p className="text-sm text-[var(--color-ink-muted)]">
              {!ended && 'Everything is checked again when you confirm. '}
              Evidence, decisions, knowledge and history stay as they are.
              {!ended &&
                ' Ending a membership is final. To stop someone’s access for a while, suspend it instead.'}
            </p>
          </>
        )}

        <div className="flex flex-wrap gap-2">
          {!ended && (
            <Button
              variant="danger"
              disabled={busy || review === null}
              onClick={() => void attempt(onEndMembership)}
            >
              End membership
            </Button>
          )}
          <Button variant="secondary" disabled={busy} onClick={onClose}>
            {ended ? 'Close' : 'Cancel'}
          </Button>
        </div>
      </Card>
    </section>
  );
}
