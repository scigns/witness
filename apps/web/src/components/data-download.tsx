'use client';

/** A copy of someone's or somewhere's data, saved as one ZIP file. */

import { useState, type ReactNode } from 'react';

import { ApiError } from '@/lib/api';
import { Button, Card, ErrorNotice } from '@/components/ui';

export function DataDownload({
  title,
  filename,
  fetchCopy,
  children,
}: {
  /** Both the heading and the button. */
  title: string;
  /** Without the date and extension, which are added. */
  filename: string;
  fetchCopy: () => Promise<Blob>;
  children: ReactNode;
}) {
  const [state, setState] = useState<'idle' | 'preparing' | 'done'>('idle');
  const [error, setError] = useState<string | null>(null);

  const download = async () => {
    setState('preparing');
    setError(null);
    try {
      const url = URL.createObjectURL(await fetchCopy());
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = `${filename}-${new Date().toISOString().slice(0, 10)}.zip`;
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
      <h2 className="text-lg font-semibold">{title}</h2>
      <div className="space-y-3 text-sm text-[var(--color-ink-muted)]">{children}</div>
      {error !== null && <ErrorNotice message={error} />}
      <div className="flex flex-wrap items-center gap-3">
        <Button
          variant="secondary"
          disabled={state === 'preparing'}
          onClick={() => void download()}
        >
          {state === 'preparing' ? 'Preparing…' : title}
        </Button>
        <span role="status" className="text-sm text-[var(--color-ink-muted)]">
          {state === 'done' && 'Your copy has been downloaded.'}
        </span>
      </div>
    </Card>
  );
}

/** What an institution's copy leaves out, said before it is taken. */
export function InstitutionalCopyLimits() {
  return (
    <>
      <p>
        An administrator’s role does not override what participants or a community agreed to. Words
        from participants who withdrew, or who do not now agree to your own use, are left out with
        anything drawn from them. So is confidential or restricted knowledge, with its evidence.
        Personal workspaces are never included. For now, the history of deleted items is missing
        too, so this is not yet a complete copy.
      </p>
      <p>
        The file is not encrypted, and holds people’s names and email addresses. Keep it somewhere
        only the right people can open. Each download is recorded in the audit history.
      </p>
    </>
  );
}
