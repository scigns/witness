'use client';

import { useEffect, useState, type FormEvent } from 'react';

import type { ErasurePreviewView, RetentionItemView, RetentionView } from '@witness/contracts';

import { api, ApiError, type ActingUser } from '@/lib/api';
import { Button, Card, ErrorNotice } from './ui';

const INPUT = 'rounded border border-[var(--color-line)] bg-[var(--color-paper)] px-2 py-1';
const MESSAGE = 'Something went wrong. Nothing was changed.';

/** Lets an administrator say how long a program keeps things, and see what is past that. */
export function RetentionControl({ workspaceId, user }: { workspaceId: string; user: ActingUser }) {
  const [retention, setRetention] = useState<RetentionView | null>(null);
  const [months, setMonths] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const show = (view: RetentionView) => {
    setRetention(view);
    setMonths(view.months === null ? '' : String(view.months));
  };

  useEffect(() => {
    let cancelled = false;
    api
      .getRetention(workspaceId, user)
      .then((view) => {
        if (!cancelled) show(view);
      })
      .catch((caught: unknown) => {
        if (!cancelled) {
          setError(caught instanceof ApiError ? caught.message : 'Couldn’t load what is due.');
        }
      });
    return () => {
      cancelled = true;
    };
  }, [workspaceId, user]);

  const change = async (request: () => Promise<RetentionView>): Promise<boolean> => {
    setBusy(true);
    setError(null);
    try {
      show(await request());
      return true;
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.message : MESSAGE);
      return false;
    } finally {
      setBusy(false);
    }
  };

  const preview = async (item: RetentionItemView): Promise<ErasurePreviewView | null> => {
    setBusy(true);
    setError(null);
    try {
      return await api.previewErasure(workspaceId, item, user);
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.message : MESSAGE);
      return null;
    } finally {
      setBusy(false);
    }
  };

  const save = (event: FormEvent) => {
    event.preventDefault();
    void change(() =>
      api.setRetentionPeriod(
        workspaceId,
        { months: months.trim() === '' ? null : Number(months) },
        user,
      ),
    );
  };

  return (
    <section aria-labelledby="retention-heading" className="space-y-3">
      <h2 id="retention-heading" className="text-lg font-semibold">
        How long to keep things
      </h2>
      <Card className="space-y-4">
        <p className="text-sm text-[var(--color-ink-muted)]">
          Set a period to list closed sessions and records that are older than it. Nothing is
          deleted until you confirm it.
        </p>
        {error !== null && <ErrorNotice message={error} />}
        {retention !== null && (
          <>
            <form onSubmit={save} className="flex flex-wrap items-end gap-3 text-sm">
              <label className="space-y-1">
                <span className="block font-medium">Months to keep</span>
                <input
                  type="number"
                  min={1}
                  max={1200}
                  step={1}
                  value={months}
                  placeholder="Not set"
                  onChange={(event) => setMonths(event.target.value)}
                  className={`${INPUT} w-28`}
                />
              </label>
              <Button type="submit" disabled={busy || months === String(retention.months ?? '')}>
                Save
              </Button>
            </form>
            {retention.items.length === 0 ? (
              <p className="text-sm">
                {retention.months === null ? 'No period is set.' : 'Nothing is past the period.'}
              </p>
            ) : (
              <ul className="divide-y divide-[var(--color-line)]">
                {retention.items.map((item) => (
                  <RetentionItem
                    key={item.id}
                    item={item}
                    busy={busy}
                    onHold={(reason) =>
                      change(() => api.setRetentionHold(workspaceId, item, { reason }, user))
                    }
                    onPreview={() => preview(item)}
                    onErase={() => change(() => api.eraseItem(workspaceId, item, user))}
                  />
                ))}
              </ul>
            )}
            {retention.more && (
              <p className="text-sm text-[var(--color-ink-muted)]">
                Only the oldest {retention.items.length} are listed.
              </p>
            )}
          </>
        )}
      </Card>
    </section>
  );
}

function RetentionItem({
  item,
  busy,
  onHold,
  onPreview,
  onErase,
}: {
  item: RetentionItemView;
  busy: boolean;
  onHold: (reason: string | null) => Promise<boolean>;
  onPreview: () => Promise<ErasurePreviewView | null>;
  onErase: () => Promise<boolean>;
}) {
  const [reason, setReason] = useState<string | null>(null);
  const [erasing, setErasing] = useState<ErasurePreviewView | null>(null);
  const day = new Date(item.since).toLocaleDateString(undefined, { dateStyle: 'medium' });

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (reason !== null && (await onHold(reason))) setReason(null);
  };

  return (
    <li className="space-y-2 py-3 text-sm">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0">
          <p className="break-words font-medium">{item.title}</p>
          <p className="text-[var(--color-ink-muted)]">
            {item.type === 'record' ? `Record, captured ${day}` : `Session, ${day}`}
          </p>
        </div>
        {item.holdReason !== null ? (
          <Button
            disabled={busy}
            onClick={() => void onHold(null)}
            aria-label={`Release the hold on ${item.title}`}
          >
            Release hold
          </Button>
        ) : (
          reason === null &&
          erasing === null && (
            <div className="flex flex-wrap gap-2">
              <Button onClick={() => setReason('')} aria-label={`Put ${item.title} on hold`}>
                Put on hold
              </Button>
              <Button
                disabled={busy}
                onClick={() => void onPreview().then(setErasing)}
                aria-label={`Delete ${item.title}`}
              >
                Delete…
              </Button>
            </div>
          )
        )}
      </div>
      {item.holdReason !== null && <p className="break-words">On hold: {item.holdReason}</p>}
      {erasing !== null && (
        <div role="group" aria-label={`Confirm deleting ${item.title}`} className="space-y-2">
          <p>{whatGoes(item, erasing)}</p>
          <p>
            This cannot be undone. The audit history keeps who did what and when, without what it
            said. Copies already downloaded, and backups, are not changed.
          </p>
          <div className="flex flex-wrap gap-2">
            <Button variant="danger" disabled={busy} onClick={() => void onErase()}>
              Delete for good
            </Button>
            <Button onClick={() => setErasing(null)}>Cancel</Button>
          </div>
        </div>
      )}
      {item.holdReason === null && reason !== null && (
        <form onSubmit={(event) => void submit(event)} className="flex flex-wrap items-end gap-2">
          <label className="w-full space-y-1 sm:w-auto sm:flex-1">
            <span className="block">Why must this be kept?</span>
            <input
              value={reason}
              maxLength={500}
              onChange={(event) => setReason(event.target.value)}
              className={`${INPUT} w-full`}
            />
          </label>
          <Button type="submit" disabled={busy || reason.trim() === ''}>
            Keep it
          </Button>
          <Button onClick={() => setReason(null)}>Cancel</Button>
        </form>
      )}
    </li>
  );
}

const KINDS: readonly (readonly [string, string, string])[] = [
  ['SessionParticipant', 'participant', 'participants'],
  ['Evidence', 'piece of evidence', 'pieces of evidence'],
  ['EvidenceAttachment', 'recording or upload', 'recordings and uploads'],
  ['Transcript', 'transcript', 'transcripts'],
  ['Decision', 'decision', 'decisions'],
  ['Commitment', 'commitment', 'commitments'],
  ['ActionItem', 'action', 'actions'],
  ['Report', 'report', 'reports'],
  ['Resource', 'resource', 'resources'],
  ['KnowledgeAssertion', 'piece of knowledge', 'pieces of knowledge'],
];

function whatGoes(item: RetentionItemView, { erased, keptKnowledge }: ErasurePreviewView): string {
  if (item.type === 'record') return 'This deletes the record.';
  const parts = KINDS.flatMap(([kind, one, many]) => {
    const count = erased[kind] ?? 0;
    return count === 0 ? [] : [`${count} ${count === 1 ? one : many}`];
  });
  const list = new Intl.ListFormat('en', { type: 'conjunction' }).format(parts);
  return [
    parts.length === 0
      ? 'This deletes the session and everything in it.'
      : `This deletes the session and everything in it: ${list}.`,
    keptKnowledge > 0
      ? 'Knowledge that other sessions also support is kept, without this session as a source.'
      : '',
  ]
    .join(' ')
    .trim();
}
