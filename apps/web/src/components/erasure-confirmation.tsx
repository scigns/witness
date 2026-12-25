'use client';

import { useState } from 'react';

import type { ErasurePreviewView, RetainedType } from '@witness/contracts';

import { api, ApiError } from '@/lib/api';
import { Button, Card, ErrorNotice } from './ui';

/** What will go, and the last chance not to. */
export function ErasureConfirmation({
  title,
  type,
  preview,
  busy,
  onErase,
  onCancel,
}: {
  title: string;
  type: RetainedType;
  preview: ErasurePreviewView;
  busy: boolean;
  onErase: () => void;
  onCancel: () => void;
}) {
  return (
    <div role="group" aria-label={`Confirm deleting ${title}`} className="space-y-2">
      <p>{whatGoes(type, preview)}</p>
      <p>
        This cannot be undone. The audit history keeps who did what and when, without what it said.
        Copies already downloaded, and backups, are not changed.
      </p>
      <div className="flex flex-wrap gap-2">
        <Button variant="danger" disabled={busy} onClick={onErase}>
          Delete for good
        </Button>
        <Button onClick={onCancel}>Cancel</Button>
      </div>
    </div>
  );
}

/** On the page of a session or record in a personal workspace, for its owner. */
export function DeleteOwnItem({
  type,
  id,
  title,
  onDeleted,
}: {
  type: RetainedType;
  id: string;
  title: string;
  onDeleted: () => void;
}) {
  const [preview, setPreview] = useState<ErasurePreviewView | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const kind = type === 'record' ? 'record' : 'session';

  const attempt = async <T,>(
    request: () => Promise<T>,
    done: (result: T) => void,
    failed?: () => void,
  ) => {
    setBusy(true);
    setError(null);
    try {
      done(await request());
    } catch (caught) {
      failed?.();
      setError(
        caught instanceof ApiError
          ? caught.message
          : `Something went wrong. Reload the page to see if the ${kind} is still here.`,
      );
    } finally {
      setBusy(false);
    }
  };

  return (
    <section aria-labelledby="delete-heading" className="space-y-3">
      <h2 id="delete-heading" className="text-lg font-semibold">
        Delete this {kind}
      </h2>
      <Card className="space-y-3 text-sm">
        {error !== null && <ErrorNotice message={error} />}
        {preview === null ? (
          <Button
            disabled={busy}
            onClick={() => void attempt(() => api.previewOwnErasure({ type, id }), setPreview)}
          >
            Delete…
          </Button>
        ) : (
          <ErasureConfirmation
            title={title}
            type={type}
            preview={preview}
            busy={busy}
            onErase={() =>
              // Whatever refuses it, what would go has to be looked at again.
              void attempt(
                () => api.eraseOwnItem({ type, id }, { plan: preview.plan }),
                onDeleted,
                () => setPreview(null),
              )
            }
            onCancel={() => setPreview(null)}
          />
        )}
      </Card>
    </section>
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

function whatGoes(type: RetainedType, preview: ErasurePreviewView): string {
  const { erased, quarantinedKnowledge, untraceableUploads } = preview;
  if (type === 'record') return 'This deletes the record.';
  const parts = KINDS.flatMap(([kind, one, many]) => {
    const count = erased[kind] ?? 0;
    return count === 0 ? [] : [`${count} ${count === 1 ? one : many}`];
  });
  const list = new Intl.ListFormat('en', { type: 'conjunction' }).format(parts);
  return [
    parts.length === 0
      ? 'This deletes the session and everything in it.'
      : `This deletes the session and everything in it: ${list}.`,
    quarantinedKnowledge > 0
      ? 'Knowledge that other sessions also support is hidden until a reviewer confirms it again.'
      : '',
    untraceableUploads > 0
      ? 'Uploads removed from this workspace earlier may have been part of it. Their titles stay in the audit history.'
      : '',
  ]
    .join(' ')
    .trim();
}
