'use client';

import { useEffect, useMemo, useState, type FormEvent, type ReactNode } from 'react';

import type {
  ErasurePreviewView,
  RetentionItemView,
  RetentionView,
  UnfinishedErasureView,
} from '@witness/contracts';

import { api, ApiError, type ActingUser } from '@/lib/api';
import { ErasureConfirmation } from './erasure-confirmation';
import { Button, Card, ErrorNotice } from './ui';

const INPUT = 'rounded border border-[var(--color-line)] bg-[var(--color-paper)] px-2 py-1';
const MESSAGE = 'Something went wrong. Nothing was changed.';
/** The answer never came, so it may well have been deleted. */
const UNKNOWN = 'Something went wrong. Reload the page to see whether it was deleted.';

interface RetentionActions {
  readonly get: () => Promise<RetentionView>;
  readonly setPeriod: (months: number | null) => Promise<RetentionView>;
  readonly preview: (item: RetentionItemView) => Promise<ErasurePreviewView>;
  readonly erase: (item: RetentionItemView, plan: string) => Promise<RetentionView>;
  /** Left out for an owner, whom nobody else can ask to keep something. */
  readonly setHold?: (item: RetentionItemView, reason: string | null) => Promise<RetentionView>;
}

const OWN: RetentionActions = {
  get: () => api.getOwnRetention(),
  setPeriod: (months) => api.setOwnRetentionPeriod({ months }),
  preview: (item) => api.previewOwnErasure(item),
  erase: (item, plan) => api.eraseOwnItem(item, { plan }),
};

/** Lets an administrator say how long a program keeps things, and see what is past that. */
export function RetentionControl({ workspaceId, user }: { workspaceId: string; user: ActingUser }) {
  const actions = useMemo<RetentionActions>(
    () => ({
      get: () => api.getRetention(workspaceId, user),
      setPeriod: (months) => api.setRetentionPeriod(workspaceId, { months }, user),
      preview: (item) => api.previewErasure(workspaceId, item, user),
      erase: (item, plan) => api.eraseItem(workspaceId, item, { plan }, user),
      setHold: (item, reason) => api.setRetentionHold(workspaceId, item, { reason }, user),
    }),
    [workspaceId, user],
  );
  return (
    <RetentionPanel heading="How long to keep things" actions={actions}>
      Set a period to list closed sessions and records that are older than it. Nothing is deleted
      until you confirm it.
    </RetentionPanel>
  );
}

/** The same for a personal workspace, where the period is only its owner's reminder. */
export function OwnRetentionControl() {
  return (
    <RetentionPanel heading="Old items in my personal workspace" actions={OWN}>
      Set a period to be shown closed sessions and records that are older than it. Nothing is
      deleted until you confirm it. You can also delete any session or record from its own page, at
      any time.
    </RetentionPanel>
  );
}

function RetentionPanel({
  heading,
  actions,
  children,
}: {
  heading: string;
  actions: RetentionActions;
  children: ReactNode;
}) {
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
    actions
      .get()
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
  }, [actions]);

  const change = async (
    request: () => Promise<RetentionView>,
    otherwise = MESSAGE,
  ): Promise<boolean> => {
    setBusy(true);
    setError(null);
    try {
      show(await request());
      return true;
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.message : otherwise);
      return false;
    } finally {
      setBusy(false);
    }
  };

  const preview = async (item: RetentionItemView): Promise<ErasurePreviewView | null> => {
    setBusy(true);
    setError(null);
    try {
      return await actions.preview(item);
    } catch (caught) {
      setError(caught instanceof ApiError ? caught.message : MESSAGE);
      return null;
    } finally {
      setBusy(false);
    }
  };

  const save = (event: FormEvent) => {
    event.preventDefault();
    void change(() => actions.setPeriod(months.trim() === '' ? null : Number(months)));
  };

  const { setHold } = actions;
  return (
    <section aria-labelledby="retention-heading" className="space-y-3">
      <h2 id="retention-heading" className="text-lg font-semibold">
        {heading}
      </h2>
      <Card className="space-y-4">
        <p className="text-sm text-[var(--color-ink-muted)]">{children}</p>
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
                    onHold={setHold && ((reason) => change(() => setHold(item, reason)))}
                    onPreview={() => preview(item)}
                    onErase={(plan) => change(() => actions.erase(item, plan), UNKNOWN)}
                  />
                ))}
              </ul>
            )}
            {retention.more && (
              <p className="text-sm text-[var(--color-ink-muted)]">
                Only the oldest {retention.items.length} are listed.
              </p>
            )}
            {retention.unfinished.length > 0 && (
              <div role="status" className="space-y-1 text-sm">
                <p className="font-medium">Still being removed</p>
                <ul className="space-y-1">
                  {retention.unfinished.map((erasure) => (
                    <li key={erasure.id}>{whatIsLeft(erasure)}</li>
                  ))}
                </ul>
              </div>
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
  onHold?: ((reason: string | null) => Promise<boolean>) | undefined;
  onPreview: () => Promise<ErasurePreviewView | null>;
  onErase: (plan: string) => Promise<boolean>;
}) {
  const [reason, setReason] = useState<string | null>(null);
  const [erasing, setErasing] = useState<ErasurePreviewView | null>(null);
  const day = new Date(item.since).toLocaleDateString(undefined, { dateStyle: 'medium' });

  // Whatever refused it, the plan has to be looked at again.
  const erase = async (plan: string) => {
    if (!(await onErase(plan))) setErasing(null);
  };

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (reason !== null && (await onHold?.(reason))) setReason(null);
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
            onClick={() => void onHold?.(null)}
            aria-label={`Release the hold on ${item.title}`}
          >
            Release hold
          </Button>
        ) : (
          reason === null &&
          erasing === null && (
            <div className="flex flex-wrap gap-2">
              {onHold && (
                <Button onClick={() => setReason('')} aria-label={`Put ${item.title} on hold`}>
                  Put on hold
                </Button>
              )}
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
        <ErasureConfirmation
          title={item.title}
          type={item.type}
          preview={erasing}
          busy={busy}
          onErase={() => void erase(erasing.plan)}
          onCancel={() => setErasing(null)}
        />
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

function whatIsLeft({ type, confirmedAt, filesLeft }: UnfinishedErasureView): string {
  const day = new Date(confirmedAt).toLocaleDateString(undefined, { dateStyle: 'medium' });
  const files = filesLeft === 1 ? 'one file' : `${filesLeft} files`;
  const what = filesLeft === 0 ? 'its copy in the knowledge graph' : files;
  return `A ${type === 'record' ? 'record' : 'session'} deleted on ${day}: Witness is still removing ${what}, and keeps trying until it is gone.`;
}
