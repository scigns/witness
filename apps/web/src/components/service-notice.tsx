'use client';

/** Above every page, signed in or not: Witness is closed, or a change is not final yet. */

import { useSyncExternalStore } from 'react';

import { currentNotice, subscribeToNotice, type ServiceNotice } from '@/lib/service-notice';

const SAYS: Readonly<Record<ServiceNotice, { readonly title: string; readonly text: string }>> = {
  restricted: {
    title: 'Witness is closed for the moment.',
    text: 'It opens again once it has made sure that its records are the current ones. Until then nothing can be read or changed, and what you were just doing was not saved. Whoever runs Witness has been told. Keep this page open: it tries again by itself.',
  },
  unconfirmed: {
    title: 'A recent change is not final yet.',
    text: 'Somebody’s access, consent or content was taken away. That is in force now, but Witness could not yet confirm that it is recorded outside this server, and keeps trying. Until this message goes, do not rely on it as permanent.',
  },
};

export function ServiceNoticeBanner() {
  const notice = useSyncExternalStore(subscribeToNotice, currentNotice, () => null);
  // Always there, so that a screen reader hears it when it is filled.
  return (
    <div role="status" aria-live="polite">
      {notice !== null && (
        <p className="border-b border-amber-700 bg-amber-100 px-4 py-3 text-center text-sm text-amber-950">
          <strong>{SAYS[notice].title}</strong> {SAYS[notice].text}
        </p>
      )}
    </div>
  );
}
