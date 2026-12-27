'use client';

/**
 * Where the browser lands when `GET /api/v1/auth/callback` denies a sign-in.
 * `reason` is a small closed set the backend chose deliberately — never a
 * raw error message — so this page can explain the denial in plain language
 * without risking a leaked internal detail.
 */

import { use } from 'react';
import Link from 'next/link';

import { ErrorNotice } from '@/components/ui';

const REASON_MESSAGES: Record<string, string> = {
  unknown_identity:
    'This account does not yet have access to Witness. If your organisation invited you, use the invitation link. Otherwise, request access from your organisation administrator.',
  identity_retired:
    'This sign-in was removed from a Witness account, so it no longer opens one. If it was yours, use the sign-in you kept. If you have been invited at this address, ask the administrator who invited you to have a new sign-in set up for it.',
  account_suspended: 'This account has been suspended. Contact an administrator.',
  account_deactivated: 'This account has been deactivated. Contact an administrator.',
  invitation_paused:
    'Your invitation is on hold because nobody who can act for the organisation is responsible for it at present. Ask an administrator there to take responsibility for it.',
  sign_in_closed:
    'Nobody can sign in at the moment, because the sign-in service is being checked or recovered. Your account has not changed. Please try again later.',
  invalid_callback: 'The sign-in could not be completed. Please try again.',
};

export default function AuthErrorPage({
  searchParams,
}: {
  searchParams: Promise<{ reason?: string }>;
}) {
  const { reason } = use(searchParams);
  const message =
    (reason !== undefined && REASON_MESSAGES[reason]) || REASON_MESSAGES['invalid_callback']!;

  return (
    <div className="mx-auto max-w-md space-y-4">
      <h1 className="text-2xl font-semibold tracking-tight">Sign-in failed</h1>
      <ErrorNotice message={message} />
      <Link href="/signin" className="text-sm underline">
        Try again
      </Link>
    </div>
  );
}
