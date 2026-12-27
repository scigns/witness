'use client';

/**
 * Evidence detail — full edit while a draft, submit, withdraw, related-
 * evidence links, review lifecycle, clarifications, corrections, and
 * history (BUILD_ROADMAP.md Milestones 5 and 6).
 *
 * Every mutation sends the evidence's current `version` back as
 * `expectedVersion`, mirroring the session detail page — a `409
 * STALE_VERSION` response is handled as its own state (`staleUpdate`)
 * rather than folded into the generic error banner, because the fix is
 * different: reload, not retry.
 *
 * The review section reuses `evidence.permittedReviewActions` and
 * `evidence.canCorrect` — server-computed, so this page never reimplements
 * the review-lifecycle state machine or the "are you the assigned
 * reviewer" check; it only offers the actions the server already says are
 * possible, and a 403 from actually calling one is shown like any other
 * error. Nothing here ever displays a restricted participant identity: the
 * assignment and clarification views only ever carry a Witness user id (the
 * reviewer) and `ActorView`s (who asked, who answered), never a session
 * participant's identity.
 */

import Link from 'next/link';
import { use, useCallback, useEffect, useRef, useState } from 'react';

import {
  EVIDENCE_CORRECTION_TYPES,
  EVIDENCE_LINK_TYPES,
  type ClarificationView,
  type EvidenceCorrectionType,
  type EvidenceDetail,
  type EvidenceLinkView,
  type ReviewAssignmentView,
  type TranscriptView,
} from '@witness/contracts';

import { attributionNote } from '@witness/contracts';
import { api, ApiError } from '@/lib/api';
import { useSession } from '@/lib/session';
import { canOpen, StoredFileNotice } from '@/components/stored-file-state';
import { Button, Card, ErrorNotice, EvidenceReviewStatusBadge } from '@/components/ui';

const CORRECTION_TYPE_LABELS: Record<EvidenceCorrectionType, string> = {
  clerical: 'Clerical (typo or formatting fix)',
  participant_clarification: "Incorporates the source's clarification",
  facilitator_interpretation: "Facilitator's interpretive gloss",
  substantive: 'Substantive change to what the evidence claims',
};

const LINK_TYPE_LABELS: Record<(typeof EVIDENCE_LINK_TYPES)[number], string> = {
  supports: 'Supports',
  contradicts: 'Contradicts',
  clarifies: 'Clarifies',
  duplicates: 'Duplicates',
  follows_from: 'Follows from',
  related_to: 'Related to',
};

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KB', 'MB', 'GB'];
  let value = bytes / 1024;
  let unitIndex = 0;
  while (value >= 1024 && unitIndex < units.length - 1) {
    value /= 1024;
    unitIndex += 1;
  }
  return `${value.toFixed(1)} ${units[unitIndex]}`;
}

/**
 * The API's `CONSENT_NOT_GRANTED` message names the internal consent
 * category (e.g. "Category 'evidence_submission' was refused.") — accurate
 * for an audit log, not something to hand a facilitator to interpret. This
 * is the one place that error is reworded into plain language; every other
 * `ApiError` is shown as-is.
 */
function describeAttachmentError(caught: unknown): string {
  if (caught instanceof ApiError && caught.code === 'CONSENT_NOT_GRANTED') {
    return 'This participant has not given permission to submit this file as evidence, or that permission was withdrawn. Ask them to confirm consent again before attaching it.';
  }
  return caught instanceof ApiError ? caught.message : 'Something went wrong.';
}

/** Who this page may offer as a reviewer: a member of the evidence's workspace. */
interface ReviewerOption {
  readonly id: string;
  readonly displayName: string;
}

/**
 * Membership states that still mean "part of this workspace". A suspended or
 * removed member must not appear in the picker — assigning to them would
 * create work nobody can do.
 */
const ELIGIBLE_REVIEWER_STATES = new Set(['invited', 'active']);

export default function EvidenceDetailPage({
  params,
}: {
  params: Promise<{ id: string; sessionId: string; evidenceId: string }>;
}) {
  const { id: workspaceId, sessionId, evidenceId } = use(params);
  const { user, ready } = useSession();

  const [evidence, setEvidence] = useState<EvidenceDetail | null>(null);
  const [links, setLinks] = useState<EvidenceLinkView[]>([]);
  const [history, setHistory] = useState<
    { id: string; action: string; occurredAt: string; metadata: Record<string, string> }[]
  >([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [forbidden, setForbidden] = useState(false);
  const [staleUpdate, setStaleUpdate] = useState(false);
  const [busy, setBusy] = useState(false);

  const [editing, setEditing] = useState(false);
  const [editTitle, setEditTitle] = useState('');
  const [editContent, setEditContent] = useState('');
  const [editTags, setEditTags] = useState('');

  const [withdrawing, setWithdrawing] = useState(false);
  const [withdrawReason, setWithdrawReason] = useState('');

  const [attachmentFile, setAttachmentFile] = useState<File | null>(null);
  const [attachmentBusy, setAttachmentBusy] = useState(false);
  const [attachmentError, setAttachmentError] = useState<string | null>(null);
  const [attachmentContentUrl, setAttachmentContentUrl] = useState<string | null>(null);
  const [attachmentLoadingContent, setAttachmentLoadingContent] = useState(false);

  // Browser recording — an alternative to picking a file, producing the same
  // kind of File the existing upload path already accepts (MediaRecorder's
  // default output, audio/webm, is already in the file input's `accept`
  // list above). Feature-detected rather than assumed: Safari's support is
  // inconsistent, and a missing MediaRecorder should show a clear
  // unsupported message rather than a broken control.
  //
  // `null`, not `false`, until the detection effect below actually runs —
  // this state starts as "not yet checked", not "unsupported". Collapsing
  // those into one boolean showed the "not available" message to every
  // supported browser too, for one frame, on every page load.
  const [recordingSupported, setRecordingSupported] = useState<boolean | null>(null);
  const [recordingConsentConfirmed, setRecordingConsentConfirmed] = useState(false);
  const [recordingStatus, setRecordingStatus] = useState<'idle' | 'recording' | 'paused'>('idle');
  const [recordingSeconds, setRecordingSeconds] = useState(0);
  const [recordingError, setRecordingError] = useState<string | null>(null);
  const [recordedUrl, setRecordedUrl] = useState<string | null>(null);
  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const mediaStreamRef = useRef<MediaStream | null>(null);
  const recordedChunksRef = useRef<Blob[]>([]);
  const recordingTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);

  const [transcript, setTranscript] = useState<TranscriptView | null>(null);
  const [transcriptBusy, setTranscriptBusy] = useState(false);
  const [transcriptError, setTranscriptError] = useState<string | null>(null);
  const [editingTranscript, setEditingTranscript] = useState(false);
  const [transcriptEditText, setTranscriptEditText] = useState('');

  const [linkType, setLinkType] = useState<(typeof EVIDENCE_LINK_TYPES)[number]>('related_to');
  const [linkTargetId, setLinkTargetId] = useState('');
  const [linkNote, setLinkNote] = useState('');
  const [linkBusy, setLinkBusy] = useState(false);
  const [linkError, setLinkError] = useState<string | null>(null);

  const [assignment, setAssignment] = useState<ReviewAssignmentView | null>(null);
  const [clarifications, setClarifications] = useState<ClarificationView[]>([]);
  const [users, setUsers] = useState<ReviewerOption[]>([]);
  const [reviewBusy, setReviewBusy] = useState(false);
  const [reviewError, setReviewError] = useState<string | null>(null);

  const [assigningReviewerId, setAssigningReviewerId] = useState('');
  const [reassigning, setReassigning] = useState(false);

  const [correcting, setCorrecting] = useState(false);
  const [correctionType, setCorrectionType] = useState<EvidenceCorrectionType>('clerical');
  const [correctionReason, setCorrectionReason] = useState('');
  const [correctionTitle, setCorrectionTitle] = useState('');
  const [correctionContent, setCorrectionContent] = useState('');

  const [decisionReason, setDecisionReason] = useState('');
  const [rejecting, setRejecting] = useState(false);

  const [clarifying, setClarifying] = useState(false);
  const [clarificationQuestion, setClarificationQuestion] = useState('');
  const [respondingId, setRespondingId] = useState<string | null>(null);
  const [responseText, setResponseText] = useState('');

  const load = useCallback(
    async (cancelledRef: { current: boolean }) => {
      try {
        const [evidenceResult, linksResult, historyResult] = await Promise.all([
          api.getEvidence(workspaceId, sessionId, evidenceId, user),
          api.listEvidenceLinks(workspaceId, sessionId, evidenceId, user),
          api.getEvidenceHistory(workspaceId, sessionId, evidenceId, user),
        ]);
        if (cancelledRef.current) return;
        setEvidence(evidenceResult);
        setTranscript(evidenceResult.transcript);
        setEditTitle(evidenceResult.title);
        setEditContent(evidenceResult.content);
        setEditTags(evidenceResult.tags.join(', '));
        setCorrectionTitle(evidenceResult.title);
        setCorrectionContent(evidenceResult.content);
        setLinks(linksResult.links);
        setHistory(historyResult.events);
        setError(null);
        setForbidden(false);
      } catch (caught) {
        if (cancelledRef.current) return;
        if (caught instanceof ApiError && caught.status === 403) {
          setForbidden(true);
        } else {
          setError(caught instanceof ApiError ? caught.message : 'Something went wrong.');
        }
        return;
      } finally {
        if (!cancelledRef.current) setLoading(false);
      }

      // Review data (assignment, clarifications, the reviewer picker) is
      // loaded separately and failures here never block the page above —
      // a caller without evidence_review:read still sees the evidence
      // itself, just not the review section.
      // Settled, not all: a caller who may read the assignment but not the
      // user list would otherwise lose the assignment too, and the card would
      // read "No reviewer assigned yet" for evidence that has one.
      const [assignmentResult, clarificationsResult, membersResult] = await Promise.allSettled([
        api.getReviewAssignment(workspaceId, sessionId, evidenceId, user),
        api.listClarifications(workspaceId, sessionId, evidenceId, user),
        // The workspace's members, not the whole user directory. A reviewer
        // from outside the workspace could not read the evidence they were
        // assigned, so offering one was never right — and `user:read` is an
        // administrative action a facilitator does not hold, which left the
        // picker empty for every real signed-in reviewer.
        api.listWorkspaceMemberships(workspaceId, user),
      ]);
      if (cancelledRef.current) return;
      if (assignmentResult.status === 'fulfilled') setAssignment(assignmentResult.value.assignment);
      if (clarificationsResult.status === 'fulfilled') {
        setClarifications(clarificationsResult.value.clarifications);
      }
      if (membersResult.status === 'fulfilled') {
        setUsers(
          membersResult.value.memberships
            .filter((membership) => ELIGIBLE_REVIEWER_STATES.has(membership.state))
            .map((membership) => ({
              id: membership.userId,
              displayName: membership.userDisplayName,
            })),
        );
      }
    },
    [workspaceId, sessionId, evidenceId, user],
  );

  useEffect(() => {
    if (!ready) return;
    const cancelledRef = { current: false };
    void load(cancelledRef);
    return () => {
      cancelledRef.current = true;
    };
  }, [ready, load]);

  const reload = () => {
    setStaleUpdate(false);
    setLoading(true);
    void load({ current: false });
  };

  // Revoke the object URL whenever it changes or the page unmounts — the
  // browser will not release the underlying blob memory on its own.
  useEffect(() => {
    return () => {
      if (attachmentContentUrl !== null) URL.revokeObjectURL(attachmentContentUrl);
    };
  }, [attachmentContentUrl]);

  const uploadAttachment = async () => {
    if (attachmentFile === null) return;
    setAttachmentBusy(true);
    setAttachmentError(null);
    try {
      const uploaded = await api.uploadEvidenceAttachment(
        workspaceId,
        sessionId,
        evidenceId,
        attachmentFile,
        user,
      );
      setEvidence((current) => (current === null ? current : { ...current, attachment: uploaded }));
      setAttachmentFile(null);
      if (recordedUrl !== null) {
        URL.revokeObjectURL(recordedUrl);
        setRecordedUrl(null);
      }
      setRecordingStatus('idle');
      setRecordingConsentConfirmed(false);
    } catch (caught) {
      setAttachmentError(describeAttachmentError(caught));
    } finally {
      setAttachmentBusy(false);
    }
  };

  // MediaRecorder exists but is unreliable to feature-detect via `'MediaRecorder' in window`
  // alone in older Safari; checking getUserMedia too avoids offering a control that would
  // fail immediately on start.
  //
  // Some content blockers don't leave `navigator.mediaDevices`/`getUserMedia`
  // simply `undefined` — they replace it with something that throws on
  // access. Left uncaught, that throw happens while evaluating the
  // expression below and `setRecordingSupported` never runs at all, so the
  // state is stuck at `null` ("not yet checked") forever instead of settling
  // on `false` ("checked; not available here").
  useEffect(() => {
    try {
      setRecordingSupported(
        typeof window !== 'undefined' &&
          'MediaRecorder' in window &&
          typeof navigator !== 'undefined' &&
          navigator.mediaDevices?.getUserMedia !== undefined,
      );
    } catch {
      setRecordingSupported(false);
    }
  }, []);

  // Release the microphone and stop the elapsed timer on unmount, and if the
  // user navigates away mid-recording — a stream a component no longer
  // controls must not keep the mic light on.
  useEffect(() => {
    return () => {
      if (recordingTimerRef.current !== null) clearInterval(recordingTimerRef.current);
      mediaStreamRef.current?.getTracks().forEach((track) => track.stop());
    };
  }, []);

  useEffect(() => {
    return () => {
      if (recordedUrl !== null) URL.revokeObjectURL(recordedUrl);
    };
  }, [recordedUrl]);

  function pickRecordingMimeType(): string | undefined {
    const candidates = [
      'audio/webm;codecs=opus',
      'audio/webm',
      'audio/ogg;codecs=opus',
      'audio/mp4',
    ];
    if (
      typeof MediaRecorder === 'undefined' ||
      typeof MediaRecorder.isTypeSupported !== 'function'
    ) {
      return undefined;
    }
    return candidates.find((candidate) => MediaRecorder.isTypeSupported(candidate));
  }

  const startRecording = async () => {
    if (!recordingConsentConfirmed) return;
    setRecordingError(null);
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      mediaStreamRef.current = stream;
      recordedChunksRef.current = [];
      const mimeType = pickRecordingMimeType();
      const recorder = new MediaRecorder(stream, mimeType !== undefined ? { mimeType } : undefined);
      recorder.ondataavailable = (event) => {
        if (event.data.size > 0) recordedChunksRef.current.push(event.data);
      };
      recorder.onstop = () => {
        const blob = new Blob(recordedChunksRef.current, {
          type: recorder.mimeType || 'audio/webm',
        });
        const extension =
          (recorder.mimeType || 'audio/webm').split(';')[0]?.split('/')[1] ?? 'webm';
        const file = new File([blob], `recording-${new Date().toISOString()}.${extension}`, {
          type: blob.type,
        });
        setAttachmentFile(file);
        setRecordedUrl(URL.createObjectURL(blob));
        mediaStreamRef.current?.getTracks().forEach((track) => track.stop());
        mediaStreamRef.current = null;
      };
      mediaRecorderRef.current = recorder;
      recorder.start();
      setRecordingStatus('recording');
      setRecordingSeconds(0);
      recordingTimerRef.current = setInterval(() => {
        setRecordingSeconds((seconds) => seconds + 1);
      }, 1000);
    } catch (caught) {
      setRecordingError(
        caught instanceof Error
          ? `Could not start recording: ${caught.message}`
          : 'Could not start recording. Check microphone permission and try again, or upload a file instead.',
      );
    }
  };

  const pauseRecording = () => {
    mediaRecorderRef.current?.pause();
    if (recordingTimerRef.current !== null) clearInterval(recordingTimerRef.current);
    setRecordingStatus('paused');
  };

  const resumeRecording = () => {
    mediaRecorderRef.current?.resume();
    recordingTimerRef.current = setInterval(() => {
      setRecordingSeconds((seconds) => seconds + 1);
    }, 1000);
    setRecordingStatus('recording');
  };

  const stopRecording = () => {
    mediaRecorderRef.current?.stop();
    if (recordingTimerRef.current !== null) clearInterval(recordingTimerRef.current);
    setRecordingStatus('idle');
  };

  const discardRecording = () => {
    if (recordedUrl !== null) URL.revokeObjectURL(recordedUrl);
    setRecordedUrl(null);
    setAttachmentFile(null);
    setRecordingSeconds(0);
    setRecordingConsentConfirmed(false);
  };

  function formatElapsed(totalSeconds: number): string {
    const minutes = Math.floor(totalSeconds / 60);
    const seconds = totalSeconds % 60;
    return `${minutes}:${seconds.toString().padStart(2, '0')}`;
  }

  const loadAttachmentContent = async () => {
    setAttachmentLoadingContent(true);
    setAttachmentError(null);
    try {
      const blob = await api.getEvidenceAttachmentBlob(workspaceId, sessionId, evidenceId, user);
      setAttachmentContentUrl(URL.createObjectURL(blob));
    } catch (caught) {
      setAttachmentError(caught instanceof ApiError ? caught.message : 'Something went wrong.');
    } finally {
      setAttachmentLoadingContent(false);
    }
  };

  // Transcription runs as a background job on the server (local CPU
  // inference can take minutes) — poll while it is in flight, and stop as
  // soon as it lands on a terminal status.
  useEffect(() => {
    if (transcript === null) return;
    if (transcript.status !== 'pending' && transcript.status !== 'processing') return;

    const interval = setInterval(() => {
      api
        .getTranscript(workspaceId, sessionId, evidenceId, user)
        .then(setTranscript)
        .catch(() => {
          // A transient poll failure is not worth surfacing as an error —
          // the next tick tries again.
        });
    }, 3000);

    return () => clearInterval(interval);
  }, [transcript, workspaceId, sessionId, evidenceId, user]);

  const requestTranscription = async () => {
    setTranscriptBusy(true);
    setTranscriptError(null);
    try {
      setTranscript(await api.requestTranscript(workspaceId, sessionId, evidenceId, user));
    } catch (caught) {
      setTranscriptError(caught instanceof ApiError ? caught.message : 'Something went wrong.');
    } finally {
      setTranscriptBusy(false);
    }
  };

  const retryTranscription = async () => {
    setTranscriptBusy(true);
    setTranscriptError(null);
    try {
      setTranscript(await api.retryTranscript(workspaceId, sessionId, evidenceId, user));
    } catch (caught) {
      setTranscriptError(caught instanceof ApiError ? caught.message : 'Something went wrong.');
    } finally {
      setTranscriptBusy(false);
    }
  };

  const saveTranscriptEdit = async () => {
    if (transcript === null || transcriptEditText.trim() === '') return;
    setTranscriptBusy(true);
    setTranscriptError(null);
    try {
      const updated = await api.editTranscript(
        workspaceId,
        sessionId,
        evidenceId,
        { editedText: transcriptEditText, expectedVersion: transcript.version },
        user,
      );
      setTranscript(updated);
      setEditingTranscript(false);
    } catch (caught) {
      setTranscriptError(caught instanceof ApiError ? caught.message : 'Something went wrong.');
    } finally {
      setTranscriptBusy(false);
    }
  };

  const confirmTranscription = async () => {
    if (transcript === null) return;
    setTranscriptBusy(true);
    setTranscriptError(null);
    try {
      const confirmed = await api.confirmTranscript(
        workspaceId,
        sessionId,
        evidenceId,
        { expectedVersion: transcript.version },
        user,
      );
      setTranscript(confirmed);
    } catch (caught) {
      setTranscriptError(caught instanceof ApiError ? caught.message : 'Something went wrong.');
    } finally {
      setTranscriptBusy(false);
    }
  };

  const runMutation = async (operation: () => Promise<EvidenceDetail>) => {
    setBusy(true);
    setStaleUpdate(false);
    setError(null);
    try {
      const updated = await operation();
      setEvidence(updated);
      return true;
    } catch (caught) {
      if (caught instanceof ApiError && caught.code === 'STALE_VERSION') {
        setStaleUpdate(true);
      } else if (caught instanceof ApiError && caught.status === 403) {
        setForbidden(true);
      } else {
        setError(caught instanceof ApiError ? caught.message : 'Something went wrong.');
      }
      return false;
    } finally {
      setBusy(false);
    }
  };

  const saveEdit = async () => {
    if (evidence === null) return;
    const ok = await runMutation(() =>
      api.updateEvidenceDraft(
        workspaceId,
        sessionId,
        evidenceId,
        {
          title: editTitle,
          content: editContent,
          tags: editTags
            .split(',')
            .map((tag) => tag.trim())
            .filter((tag) => tag !== ''),
          expectedVersion: evidence.version,
        },
        user,
      ),
    );
    if (ok) setEditing(false);
  };

  const submit = async () => {
    if (evidence === null) return;
    await runMutation(() =>
      api.transitionEvidence(
        workspaceId,
        sessionId,
        evidenceId,
        { action: 'submit', expectedVersion: evidence.version },
        user,
      ),
    );
  };

  const confirmWithdraw = async () => {
    if (evidence === null) return;
    const ok = await runMutation(() =>
      api.transitionEvidence(
        workspaceId,
        sessionId,
        evidenceId,
        {
          action: 'withdraw',
          reason: withdrawReason.trim() === '' ? undefined : withdrawReason,
          expectedVersion: evidence.version,
        },
        user,
      ),
    );
    if (ok) {
      setWithdrawing(false);
      setWithdrawReason('');
    }
  };

  const createLink = async () => {
    if (linkTargetId.trim() === '') return;
    setLinkBusy(true);
    setLinkError(null);
    try {
      const created = await api.createEvidenceLink(
        workspaceId,
        sessionId,
        evidenceId,
        {
          linkType,
          toEvidenceId: linkTargetId.trim(),
          note: linkNote.trim() === '' ? undefined : linkNote,
        },
        user,
      );
      setLinks((current) => [...current, created]);
      setLinkTargetId('');
      setLinkNote('');
    } catch (caught) {
      setLinkError(caught instanceof ApiError ? caught.message : 'Something went wrong.');
    } finally {
      setLinkBusy(false);
    }
  };

  const removeLink = async (linkId: string) => {
    setLinkBusy(true);
    setLinkError(null);
    try {
      await api.removeEvidenceLink(workspaceId, sessionId, evidenceId, linkId, user);
      setLinks((current) => current.filter((link) => link.id !== linkId));
    } catch (caught) {
      setLinkError(caught instanceof ApiError ? caught.message : 'Something went wrong.');
    } finally {
      setLinkBusy(false);
    }
  };

  /**
   * Re-read the evidence after a review-adjacent write. Guarded: the mutation
   * has already succeeded server-side, so a failed refresh is a stale view,
   * not a failed action, and must not surface as an error or an unhandled
   * rejection.
   */
  const refreshEvidence = async () => {
    const refreshed = await api
      .getEvidence(workspaceId, sessionId, evidenceId, user)
      .catch(() => null);
    if (refreshed !== null) setEvidence(refreshed);
  };

  const runReviewMutation = async <T,>(operation: () => Promise<T>): Promise<T | null> => {
    setReviewBusy(true);
    setReviewError(null);
    try {
      return await operation();
    } catch (caught) {
      setReviewError(caught instanceof ApiError ? caught.message : 'Something went wrong.');
      return null;
    } finally {
      setReviewBusy(false);
    }
  };

  const assignReviewer = async () => {
    if (assigningReviewerId === '') return;
    const created = await runReviewMutation(() =>
      api.assignReviewer(
        workspaceId,
        sessionId,
        evidenceId,
        { reviewerUserId: assigningReviewerId },
        user,
      ),
    );
    if (created !== null) {
      setAssignment(created);
      setAssigningReviewerId('');
      await refreshEvidence();
    }
  };

  const reassignReviewer = async () => {
    if (assignment === null || assigningReviewerId === '') return;
    const created = await runReviewMutation(() =>
      api.reassignReviewer(
        workspaceId,
        sessionId,
        evidenceId,
        assignment.id,
        { reviewerUserId: assigningReviewerId },
        user,
      ),
    );
    if (created !== null) {
      setAssignment(created);
      setAssigningReviewerId('');
      setReassigning(false);
      await refreshEvidence();
    }
  };

  const doReviewAction = async (
    action: 'begin_review' | 'resume_review' | 'validate' | 'reject',
  ) => {
    if (evidence === null) return;
    const updated = await runReviewMutation(() => {
      if (action === 'validate') {
        return api.reviewAction(
          workspaceId,
          sessionId,
          evidenceId,
          {
            action,
            reason: decisionReason.trim() === '' ? undefined : decisionReason,
            expectedVersion: evidence.version,
          },
          user,
        );
      }
      if (action === 'reject') {
        return api.reviewAction(
          workspaceId,
          sessionId,
          evidenceId,
          { action, reason: decisionReason, expectedVersion: evidence.version },
          user,
        );
      }
      return api.reviewAction(
        workspaceId,
        sessionId,
        evidenceId,
        { action, expectedVersion: evidence.version },
        user,
      );
    });
    if (updated !== null) {
      setEvidence(updated);
      setDecisionReason('');
      setRejecting(false);
      const refreshedAssignment = await api
        .getReviewAssignment(workspaceId, sessionId, evidenceId, user)
        .catch(() => null);
      if (refreshedAssignment !== null) setAssignment(refreshedAssignment.assignment);
    }
  };

  const saveCorrection = async () => {
    if (evidence === null || correctionReason.trim() === '') return;
    const updated = await runReviewMutation(() =>
      api.correctEvidence(
        workspaceId,
        sessionId,
        evidenceId,
        {
          correctionType,
          reason: correctionReason,
          title: correctionTitle,
          content: correctionContent,
          expectedVersion: evidence.version,
        },
        user,
      ),
    );
    if (updated !== null) {
      setEvidence(updated);
      setCorrecting(false);
      setCorrectionReason('');
    }
  };

  const submitClarification = async () => {
    if (clarificationQuestion.trim() === '') return;
    const created = await runReviewMutation(() =>
      api.requestClarification(
        workspaceId,
        sessionId,
        evidenceId,
        { question: clarificationQuestion },
        user,
      ),
    );
    if (created !== null) {
      setClarifications((current) => [...current, created]);
      setClarificationQuestion('');
      setClarifying(false);
      await refreshEvidence();
    }
  };

  const submitResponse = async (clarificationId: string) => {
    if (responseText.trim() === '') return;
    const updated = await runReviewMutation(() =>
      api.respondToClarification(
        workspaceId,
        sessionId,
        evidenceId,
        clarificationId,
        { response: responseText },
        user,
      ),
    );
    if (updated !== null) {
      setClarifications((current) =>
        current.map((clarification) => (clarification.id === updated.id ? updated : clarification)),
      );
      setRespondingId(null);
      setResponseText('');
    }
  };

  const closeClarification = async (clarificationId: string) => {
    const updated = await runReviewMutation(() =>
      api.closeClarification(workspaceId, sessionId, evidenceId, clarificationId, user),
    );
    if (updated !== null) {
      setClarifications((current) =>
        current.map((clarification) => (clarification.id === updated.id ? updated : clarification)),
      );
      await refreshEvidence();
    }
  };

  if (loading) {
    return (
      <p role="status" className="text-[var(--color-ink-muted)]">
        Loading…
      </p>
    );
  }

  if (forbidden) {
    return (
      <div className="space-y-4">
        <ErrorNotice message="You do not have permission to view this evidence." />
        <Link
          href={`/workspaces/${workspaceId}/sessions/${sessionId}/evidence`}
          className="text-sm underline"
        >
          ← Back to evidence
        </Link>
      </div>
    );
  }

  if (evidence === null) {
    return (
      <div className="space-y-4">
        <ErrorNotice message={error ?? `No evidence with id '${evidenceId}'.`} />
        <Link
          href={`/workspaces/${workspaceId}/sessions/${sessionId}/evidence`}
          className="text-sm underline"
        >
          ← Back to evidence
        </Link>
      </div>
    );
  }

  const canSubmit = evidence.permittedActions.includes('submit');
  const canWithdraw = evidence.permittedActions.includes('withdraw');

  return (
    <div className="max-w-2xl space-y-6">
      <Link
        href={`/workspaces/${workspaceId}/sessions/${sessionId}/evidence`}
        className="inline-block text-sm underline"
      >
        ← Back to evidence
      </Link>

      {error !== null && <ErrorNotice message={error} />}

      {staleUpdate && (
        <div
          role="alert"
          className="flex flex-wrap items-center justify-between gap-3 rounded border border-amber-600 bg-amber-50 p-4 text-sm text-amber-900 dark:bg-amber-950 dark:text-amber-200"
        >
          <span>This evidence was changed by someone else since you loaded it.</span>
          <Button variant="secondary" onClick={reload}>
            Reload
          </Button>
        </div>
      )}

      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <div className="flex items-center gap-3">
            <h1 className="text-2xl font-semibold tracking-tight">{evidence.title}</h1>
            <EvidenceReviewStatusBadge status={evidence.reviewStatus} />
          </div>
          <p className="mt-1 text-sm text-[var(--color-ink-muted)]">
            {evidence.evidenceType.replace(/_/g, ' ')} ·{' '}
            {evidence.attributionMode.replace(/_/g, ' ')}
            {' · '}
            {new Date(evidence.capturedAt).toLocaleString()}
          </p>
        </div>
        {evidence.canEdit && (
          <Button variant="secondary" disabled={busy} onClick={() => setEditing((v) => !v)}>
            {editing ? 'Cancel edit' : 'Edit'}
          </Button>
        )}
      </div>

      {editing ? (
        <Card className="space-y-4">
          <div>
            <label htmlFor="editTitle" className="mb-1 block text-sm font-medium">
              Title
            </label>
            <input
              id="editTitle"
              maxLength={300}
              value={editTitle}
              onChange={(event) => setEditTitle(event.target.value)}
              className="w-full rounded border border-[var(--color-line)] bg-[var(--color-paper)] px-3 py-2"
            />
          </div>
          <div>
            <label htmlFor="editContent" className="mb-1 block text-sm font-medium">
              Content
            </label>
            <textarea
              id="editContent"
              rows={4}
              maxLength={20000}
              value={editContent}
              onChange={(event) => setEditContent(event.target.value)}
              className="w-full rounded border border-[var(--color-line)] bg-[var(--color-paper)] px-3 py-2"
            />
          </div>
          <div>
            <label htmlFor="editTags" className="mb-1 block text-sm font-medium">
              Tags (comma-separated)
            </label>
            <input
              id="editTags"
              value={editTags}
              onChange={(event) => setEditTags(event.target.value)}
              className="w-full rounded border border-[var(--color-line)] bg-[var(--color-paper)] px-3 py-2"
            />
          </div>
          <Button
            variant="primary"
            disabled={busy || editTitle.trim() === '' || editContent.trim() === ''}
            onClick={() => void saveEdit()}
          >
            {busy ? 'Saving…' : 'Save changes'}
          </Button>
        </Card>
      ) : (
        <Card className="space-y-2 text-sm">
          <p className="whitespace-pre-wrap">{evidence.content}</p>
          {evidence.tags.length > 0 && (
            <p className="text-[var(--color-ink-muted)]">Tags: {evidence.tags.join(', ')}</p>
          )}
          {evidence.withdrawn && evidence.withdrawalReason !== undefined && (
            <p className="text-[var(--color-ink-muted)]">
              Withdrawn{evidence.withdrawalReason !== null ? `: ${evidence.withdrawalReason}` : ''}
            </p>
          )}
        </Card>
      )}

      <section aria-labelledby="attachment-heading">
        <h2 id="attachment-heading" className="mb-3 text-lg font-semibold">
          Attachment
        </h2>
        {attachmentError !== null && <ErrorNotice message={attachmentError} />}
        <Card className="space-y-3">
          {evidence.attachment !== null ? (
            <div className="space-y-3 text-sm">
              <p>
                <span className="font-medium">{evidence.attachment.originalFilename}</span>{' '}
                <span className="text-[var(--color-ink-muted)]">
                  ({formatBytes(evidence.attachment.sizeBytes)}, {evidence.attachment.contentType})
                </span>
              </p>
              <StoredFileNotice state={evidence.attachment.fileState} />
              {!canOpen(evidence.attachment.fileState) ? null : attachmentContentUrl === null ? (
                <Button
                  variant="secondary"
                  disabled={attachmentLoadingContent}
                  onClick={() => void loadAttachmentContent()}
                >
                  {attachmentLoadingContent
                    ? 'Loading…'
                    : evidence.attachment.kind === 'document'
                      ? 'Load and download'
                      : 'Load attachment'}
                </Button>
              ) : evidence.attachment.kind === 'audio' ? (
                <audio controls src={attachmentContentUrl} className="w-full">
                  <track kind="captions" />
                </audio>
              ) : evidence.attachment.kind === 'image' ? (
                // A Blob object URL, not a static asset — next/image's loader does not apply here.
                <img
                  src={attachmentContentUrl}
                  alt={evidence.attachment.originalFilename}
                  className="max-h-96 w-full rounded object-contain"
                />
              ) : (
                <a
                  href={attachmentContentUrl}
                  download={evidence.attachment.originalFilename}
                  className="text-sm underline"
                >
                  Download {evidence.attachment.originalFilename}
                </a>
              )}
              <details className="mt-3">
                <summary className="cursor-pointer text-sm text-[var(--color-ink-muted)] underline hover:no-underline">
                  File integrity details
                </summary>
                <div className="mt-2 rounded border border-[var(--color-line)] bg-[var(--color-paper)] p-3">
                  <p className="text-xs text-[var(--color-ink-muted)]">
                    Witness keeps an integrity fingerprint for the original file so later changes
                    can be detected without altering the source evidence.
                  </p>
                  <p className="mt-2 break-all font-mono text-xs text-[var(--color-ink-muted)]">
                    SHA-256 {evidence.attachment.checksumSha256}
                  </p>
                </div>
              </details>
            </div>
          ) : (
            <div className="space-y-3">
              <p className="text-sm text-[var(--color-ink-muted)]">
                No file has been attached to this evidence yet.
              </p>

              {/* Silence here previously meant "the browser can't do this" and "we
                  haven't checked yet" looked identical — a real user reasonably
                  concluded the feature had been removed. This always states which
                  of the two is true, rather than just omitting the section.
                  `=== false` deliberately excludes `null` ("not checked yet") —
                  otherwise every supported browser shows this for one frame too. */}
              {recordingSupported === false &&
                recordedUrl === null &&
                recordingStatus === 'idle' && (
                  <p className="rounded border border-[var(--color-line)] p-3 text-sm text-[var(--color-ink-muted)]">
                    Recording isn&apos;t available in this browser. You can upload an audio file
                    instead.
                  </p>
                )}

              {recordingSupported === true &&
                recordedUrl === null &&
                recordingStatus === 'idle' && (
                  <div className="space-y-2 rounded border border-[var(--color-line)] p-3">
                    <p className="text-sm font-medium">Record in browser</p>
                    {recordingError !== null && <ErrorNotice message={recordingError} />}
                    <label className="flex items-start gap-2 text-sm">
                      <input
                        type="checkbox"
                        checked={recordingConsentConfirmed}
                        onChange={(event) => setRecordingConsentConfirmed(event.target.checked)}
                        className="mt-0.5"
                      />
                      <span>
                        I confirm consent for audio recording has been captured for this
                        session&apos;s participant(s).
                      </span>
                    </label>
                    <Button
                      variant="primary"
                      disabled={!recordingConsentConfirmed}
                      onClick={() => void startRecording()}
                    >
                      Start recording
                    </Button>
                  </div>
                )}

              {recordingSupported === true &&
                (recordingStatus === 'recording' || recordingStatus === 'paused') && (
                  <div
                    className="space-y-2 rounded border border-[var(--color-line)] p-3"
                    role="status"
                    aria-live="polite"
                  >
                    <p className="flex items-center gap-2 text-sm font-medium">
                      {recordingStatus === 'recording' ? (
                        <>
                          <span
                            className="h-2 w-2 animate-pulse rounded-full bg-red-600"
                            aria-hidden="true"
                          />
                          Recording — {formatElapsed(recordingSeconds)}
                        </>
                      ) : (
                        <>Paused — {formatElapsed(recordingSeconds)}</>
                      )}
                    </p>
                    <div className="flex flex-wrap gap-2">
                      {recordingStatus === 'recording' ? (
                        <Button variant="secondary" onClick={pauseRecording}>
                          Pause
                        </Button>
                      ) : (
                        <Button variant="secondary" onClick={resumeRecording}>
                          Resume
                        </Button>
                      )}
                      <Button variant="danger" onClick={stopRecording}>
                        Stop
                      </Button>
                    </div>
                  </div>
                )}

              {recordedUrl !== null && (
                <div className="space-y-2 rounded border border-[var(--color-line)] p-3">
                  <p className="text-sm font-medium">Recording ready to attach</p>
                  <audio controls src={recordedUrl} className="w-full">
                    <track kind="captions" />
                  </audio>
                  {attachmentError !== null && <ErrorNotice message={attachmentError} />}
                  <div className="flex flex-wrap gap-2">
                    <Button
                      variant="primary"
                      disabled={attachmentBusy || attachmentFile === null}
                      onClick={() => void uploadAttachment()}
                    >
                      {attachmentBusy ? 'Uploading…' : 'Attach recording'}
                    </Button>
                    <Button
                      variant="secondary"
                      disabled={attachmentBusy}
                      onClick={discardRecording}
                    >
                      Discard and re-record
                    </Button>
                  </div>
                </div>
              )}

              {recordedUrl === null && recordingStatus === 'idle' && (
                <div className="space-y-2">
                  {/*
                    The native <input type="file"> is visually hidden (not display:none,
                    which would drop it from the tab order — `sr-only` keeps it focusable
                    and in the accessibility tree). Its own rendered width and internal
                    "Choose File / No file chosen" text are entirely browser-native and
                    were not reliably constrainable by CSS on iOS Safari — file:* styling
                    only reaches the button part, not the control's own intrinsic sizing,
                    so the row still overflowed narrow viewports there. A real <label>
                    associated by htmlFor natively opens the file picker on click/tap with
                    no JS required, so this keeps the native picker and native keyboard
                    behaviour while every pixel of what's on screen is ordinary, fully
                    constrainable markup — including the filename, now drawn from
                    `attachmentFile` state instead of the input's own unstyleable text.
                  */}
                  <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
                    <label
                      htmlFor="attachmentFile"
                      className="inline-flex w-full shrink-0 cursor-pointer items-center justify-center rounded border border-[var(--color-line)] bg-[var(--color-paper)] px-3 py-1.5 text-sm font-medium text-[var(--color-ink)] hover:bg-[var(--color-accent-soft)] sm:w-auto"
                    >
                      Choose file
                    </label>
                    <input
                      id="attachmentFile"
                      type="file"
                      accept="audio/mpeg,audio/mp4,audio/aac,audio/wav,audio/x-wav,audio/webm,audio/ogg,application/pdf,image/jpeg,image/png,image/webp"
                      onChange={(event) => setAttachmentFile(event.target.files?.[0] ?? null)}
                      className="sr-only"
                    />
                    <span className="min-w-0 flex-1 truncate text-sm text-[var(--color-ink-muted)]">
                      {attachmentFile?.name ?? 'No file chosen'}
                    </span>
                    <Button
                      variant="primary"
                      disabled={attachmentBusy || attachmentFile === null}
                      onClick={() => void uploadAttachment()}
                    >
                      {attachmentBusy ? 'Uploading…' : 'Attach file'}
                    </Button>
                  </div>
                  <p className="text-xs text-[var(--color-ink-muted)]">
                    A document or image submitted by a participant needs that participant&apos;s
                    permission to submit evidence — separate from, and not implied by, their consent
                    to be recorded or photographed.
                  </p>
                </div>
              )}
            </div>
          )}
        </Card>
      </section>

      {evidence.attachment !== null && evidence.attachment.kind === 'audio' && (
        <section aria-labelledby="transcript-heading">
          <h2 id="transcript-heading" className="mb-3 text-lg font-semibold">
            Transcript
          </h2>
          {transcriptError !== null && <ErrorNotice message={transcriptError} />}
          <Card className="space-y-3">
            {transcript === null ? (
              <div className="space-y-2">
                <p className="text-sm text-[var(--color-ink-muted)]">
                  No transcript yet. Transcription runs inside the Witness environment, so the
                  recording is not sent to an external AI service.
                </p>
                <Button
                  variant="primary"
                  disabled={transcriptBusy}
                  onClick={() => void requestTranscription()}
                >
                  {transcriptBusy ? 'Requesting…' : 'Transcribe recording'}
                </Button>
              </div>
            ) : transcript.status === 'pending' || transcript.status === 'processing' ? (
              <p className="text-sm text-[var(--color-ink-muted)]" role="status">
                {transcript.status === 'pending' ? 'Queued…' : 'Transcribing…'} This can take a few
                minutes depending on the recording length.
              </p>
            ) : transcript.status === 'failed' ? (
              <div className="space-y-2 text-sm">
                <p className="text-red-700 dark:text-red-400">
                  Transcription failed: {transcript.failureReason}
                </p>
                <Button
                  variant="secondary"
                  disabled={transcriptBusy}
                  onClick={() => void retryTranscription()}
                >
                  {transcriptBusy ? 'Retrying…' : 'Retry'}
                </Button>
              </div>
            ) : (
              <div className="space-y-3 text-sm">
                <div className="space-y-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-xs text-[var(--color-ink-muted)]">
                      Machine-generated draft
                      {transcript.language !== null ? ` · ${transcript.language}` : ''}
                    </span>
                    <span className="inline-flex items-center rounded-full border border-current px-2 py-0.5 text-xs font-medium">
                      {transcript.confirmed ? 'Human confirmed' : 'Human review required'}
                    </span>
                  </div>

                  <details>
                    <summary className="cursor-pointer text-xs text-[var(--color-ink-muted)] underline hover:no-underline">
                      Processing details
                    </summary>
                    <p className="mt-2 text-xs text-[var(--color-ink-muted)]">
                      Transcription model: <span className="font-mono">{transcript.model}</span>
                    </p>
                  </details>
                </div>
                {editingTranscript ? (
                  <div className="space-y-2">
                    <label htmlFor="transcriptEditText" className="sr-only">
                      Transcript text
                    </label>
                    <textarea
                      id="transcriptEditText"
                      rows={6}
                      maxLength={200000}
                      value={transcriptEditText}
                      onChange={(event) => setTranscriptEditText(event.target.value)}
                      className="w-full rounded border border-[var(--color-line)] bg-[var(--color-paper)] px-3 py-2"
                    />
                    <div className="flex gap-2">
                      <Button
                        variant="primary"
                        disabled={transcriptBusy || transcriptEditText.trim() === ''}
                        onClick={() => void saveTranscriptEdit()}
                      >
                        {transcriptBusy ? 'Saving…' : 'Save'}
                      </Button>
                      <Button
                        variant="secondary"
                        disabled={transcriptBusy}
                        onClick={() => setEditingTranscript(false)}
                      >
                        Cancel
                      </Button>
                    </div>
                  </div>
                ) : (
                  <>
                    <p className="whitespace-pre-wrap">{transcript.effectiveText}</p>
                    {transcript.editedText !== null && (
                      <p className="text-xs text-[var(--color-ink-muted)]">
                        Human-edited. The original AI transcript is preserved in this evidence's
                        history.
                      </p>
                    )}
                    {!transcript.confirmed && (
                      <div className="flex gap-2">
                        <Button
                          variant="secondary"
                          disabled={transcriptBusy}
                          onClick={() => {
                            setTranscriptEditText(transcript.effectiveText ?? '');
                            setEditingTranscript(true);
                          }}
                        >
                          Edit
                        </Button>
                        <Button
                          variant="primary"
                          disabled={transcriptBusy}
                          onClick={() => void confirmTranscription()}
                        >
                          Confirm
                        </Button>
                      </div>
                    )}
                  </>
                )}
              </div>
            )}
          </Card>
        </section>
      )}

      {(canSubmit || canWithdraw) && (
        <Card className="space-y-3">
          <h2 className="text-lg font-semibold">Lifecycle</h2>
          <div className="flex flex-wrap gap-2">
            {canSubmit && (
              <Button variant="primary" disabled={busy} onClick={() => void submit()}>
                Submit for review
              </Button>
            )}
            {canWithdraw && !withdrawing && (
              <Button variant="danger" disabled={busy} onClick={() => setWithdrawing(true)}>
                Withdraw
              </Button>
            )}
          </div>
          {withdrawing && (
            <div className="space-y-3 border-t border-[var(--color-line)] pt-4">
              <label htmlFor="withdrawReason" className="mb-1 block text-sm font-medium">
                Reason (optional)
              </label>
              <input
                id="withdrawReason"
                value={withdrawReason}
                onChange={(event) => setWithdrawReason(event.target.value)}
                className="w-full rounded border border-[var(--color-line)] bg-[var(--color-paper)] px-3 py-2"
              />
              <div className="flex gap-2">
                <Button variant="danger" disabled={busy} onClick={() => void confirmWithdraw()}>
                  Confirm withdrawal
                </Button>
                <Button variant="secondary" disabled={busy} onClick={() => setWithdrawing(false)}>
                  Cancel
                </Button>
              </div>
            </div>
          )}
        </Card>
      )}

      <section aria-labelledby="review-heading" className="space-y-4">
        <h2 id="review-heading" className="text-lg font-semibold">
          Review
        </h2>
        {reviewError !== null && <ErrorNotice message={reviewError} />}

        <Card className="space-y-3">
          <h3 className="text-sm font-semibold uppercase tracking-wide text-[var(--color-ink-muted)]">
            Reviewer assignment
          </h3>
          {assignment !== null ? (
            <div className="space-y-2 text-sm">
              <p>
                Assigned to{' '}
                <span className="font-medium">
                  {users.find((candidate) => candidate.id === assignment.reviewerUserId)
                    ?.displayName ?? assignment.reviewerUserId}
                </span>{' '}
                — status: {assignment.status.replace(/_/g, ' ')}
              </p>
              {!reassigning ? (
                <Button
                  variant="secondary"
                  disabled={reviewBusy}
                  onClick={() => setReassigning(true)}
                >
                  Reassign
                </Button>
              ) : (
                <div className="flex flex-wrap items-center gap-2">
                  <select
                    aria-label="New reviewer"
                    value={assigningReviewerId}
                    onChange={(event) => setAssigningReviewerId(event.target.value)}
                    className="rounded border border-[var(--color-line)] bg-[var(--color-paper)] px-3 py-2 text-sm"
                  >
                    <option value="">Choose a reviewer…</option>
                    {users.map((candidate) => (
                      <option key={candidate.id} value={candidate.id}>
                        {candidate.displayName}
                      </option>
                    ))}
                  </select>
                  <Button
                    variant="primary"
                    disabled={reviewBusy || assigningReviewerId === ''}
                    onClick={() => void reassignReviewer()}
                  >
                    Confirm reassignment
                  </Button>
                  <Button
                    variant="secondary"
                    disabled={reviewBusy}
                    onClick={() => setReassigning(false)}
                  >
                    Cancel
                  </Button>
                </div>
              )}
            </div>
          ) : (
            <div className="flex flex-wrap items-center gap-2 text-sm">
              <span className="text-[var(--color-ink-muted)]">No reviewer assigned yet.</span>
              <select
                aria-label="Assign reviewer"
                value={assigningReviewerId}
                onChange={(event) => setAssigningReviewerId(event.target.value)}
                className="rounded border border-[var(--color-line)] bg-[var(--color-paper)] px-3 py-2 text-sm"
              >
                <option value="">Choose a reviewer…</option>
                {users.map((candidate) => (
                  <option key={candidate.id} value={candidate.id}>
                    {candidate.displayName}
                  </option>
                ))}
              </select>
              <Button
                variant="primary"
                disabled={reviewBusy || assigningReviewerId === ''}
                onClick={() => void assignReviewer()}
              >
                Assign
              </Button>
            </div>
          )}
        </Card>

        {evidence.permittedReviewActions.length > 0 && (
          <Card className="space-y-3">
            <h3 className="text-sm font-semibold uppercase tracking-wide text-[var(--color-ink-muted)]">
              Review decision
            </h3>
            <div className="flex flex-wrap gap-2">
              {evidence.permittedReviewActions.includes('begin_review') && (
                <Button
                  variant="primary"
                  disabled={reviewBusy}
                  onClick={() => void doReviewAction('begin_review')}
                >
                  Begin review
                </Button>
              )}
              {evidence.permittedReviewActions.includes('resume_review') && (
                <Button
                  variant="primary"
                  disabled={reviewBusy}
                  onClick={() => void doReviewAction('resume_review')}
                >
                  Resume review
                </Button>
              )}
              {evidence.permittedReviewActions.includes('validate') && (
                <Button
                  variant="primary"
                  disabled={reviewBusy}
                  onClick={() => void doReviewAction('validate')}
                >
                  Validate
                </Button>
              )}
              {evidence.permittedReviewActions.includes('reject') && !rejecting && (
                <Button variant="danger" disabled={reviewBusy} onClick={() => setRejecting(true)}>
                  Reject
                </Button>
              )}
            </div>
            {evidence.permittedReviewActions.includes('validate') && !rejecting && (
              <div>
                <label htmlFor="decisionReason" className="mb-1 block text-sm font-medium">
                  Reason (optional for validation)
                </label>
                <input
                  id="decisionReason"
                  value={decisionReason}
                  onChange={(event) => setDecisionReason(event.target.value)}
                  className="w-full rounded border border-[var(--color-line)] bg-[var(--color-paper)] px-3 py-2"
                />
              </div>
            )}
            {rejecting && (
              <div className="space-y-3 border-t border-[var(--color-line)] pt-4">
                <label htmlFor="rejectReason" className="mb-1 block text-sm font-medium">
                  Rejection reason <span aria-hidden="true">*</span>
                  <span className="sr-only">(required)</span>
                </label>
                <input
                  id="rejectReason"
                  required
                  value={decisionReason}
                  onChange={(event) => setDecisionReason(event.target.value)}
                  className="w-full rounded border border-[var(--color-line)] bg-[var(--color-paper)] px-3 py-2"
                />
                <div className="flex gap-2">
                  <Button
                    variant="danger"
                    disabled={reviewBusy || decisionReason.trim() === ''}
                    onClick={() => void doReviewAction('reject')}
                  >
                    Confirm rejection
                  </Button>
                  <Button
                    variant="secondary"
                    disabled={reviewBusy}
                    onClick={() => setRejecting(false)}
                  >
                    Cancel
                  </Button>
                </div>
              </div>
            )}
            {evidence.reviewDecisionReason !== null && (
              <p className="text-sm text-[var(--color-ink-muted)]">
                Last decision reason: {evidence.reviewDecisionReason}
              </p>
            )}
          </Card>
        )}

        {evidence.canCorrect && (
          <Card className="space-y-3">
            <div className="flex items-center justify-between">
              <h3 className="text-sm font-semibold uppercase tracking-wide text-[var(--color-ink-muted)]">
                Correction
              </h3>
              {!correcting && (
                <Button
                  variant="secondary"
                  disabled={reviewBusy}
                  onClick={() => setCorrecting(true)}
                >
                  Correct
                </Button>
              )}
            </div>
            {correcting && (
              <div className="space-y-3">
                <div>
                  <label htmlFor="correctionType" className="mb-1 block text-sm font-medium">
                    Correction type
                  </label>
                  <select
                    id="correctionType"
                    value={correctionType}
                    onChange={(event) =>
                      setCorrectionType(event.target.value as EvidenceCorrectionType)
                    }
                    className="w-full rounded border border-[var(--color-line)] bg-[var(--color-paper)] px-3 py-2"
                  >
                    {EVIDENCE_CORRECTION_TYPES.map((type) => (
                      <option key={type} value={type}>
                        {CORRECTION_TYPE_LABELS[type]}
                      </option>
                    ))}
                  </select>
                </div>
                <div>
                  <label htmlFor="correctionTitle" className="mb-1 block text-sm font-medium">
                    Title
                  </label>
                  <input
                    id="correctionTitle"
                    maxLength={300}
                    value={correctionTitle}
                    onChange={(event) => setCorrectionTitle(event.target.value)}
                    className="w-full rounded border border-[var(--color-line)] bg-[var(--color-paper)] px-3 py-2"
                  />
                </div>
                <div>
                  <label htmlFor="correctionContent" className="mb-1 block text-sm font-medium">
                    Content
                  </label>
                  <textarea
                    id="correctionContent"
                    rows={4}
                    maxLength={20000}
                    value={correctionContent}
                    onChange={(event) => setCorrectionContent(event.target.value)}
                    className="w-full rounded border border-[var(--color-line)] bg-[var(--color-paper)] px-3 py-2"
                  />
                </div>
                <div>
                  <label htmlFor="correctionReason" className="mb-1 block text-sm font-medium">
                    Reason <span aria-hidden="true">*</span>
                    <span className="sr-only">(required)</span>
                  </label>
                  <input
                    id="correctionReason"
                    required
                    value={correctionReason}
                    onChange={(event) => setCorrectionReason(event.target.value)}
                    className="w-full rounded border border-[var(--color-line)] bg-[var(--color-paper)] px-3 py-2"
                  />
                </div>
                <div className="flex gap-2">
                  <Button
                    variant="primary"
                    disabled={reviewBusy || correctionReason.trim() === ''}
                    onClick={() => void saveCorrection()}
                  >
                    {reviewBusy ? 'Saving…' : 'Save correction'}
                  </Button>
                  <Button
                    variant="secondary"
                    disabled={reviewBusy}
                    onClick={() => setCorrecting(false)}
                  >
                    Cancel
                  </Button>
                </div>
              </div>
            )}
          </Card>
        )}

        <Card className="space-y-4">
          <div className="flex items-center justify-between">
            <h3 className="text-sm font-semibold uppercase tracking-wide text-[var(--color-ink-muted)]">
              Clarifications
            </h3>
            {evidence.permittedReviewActions.length > 0 && !clarifying && (
              <Button variant="secondary" disabled={reviewBusy} onClick={() => setClarifying(true)}>
                Ask a question
              </Button>
            )}
          </div>

          {clarifying && (
            <div className="space-y-3 border-b border-[var(--color-line)] pb-4">
              <label htmlFor="clarificationQuestion" className="mb-1 block text-sm font-medium">
                Question <span aria-hidden="true">*</span>
                <span className="sr-only">(required)</span>
              </label>
              <textarea
                id="clarificationQuestion"
                required
                rows={2}
                maxLength={2000}
                value={clarificationQuestion}
                onChange={(event) => setClarificationQuestion(event.target.value)}
                className="w-full rounded border border-[var(--color-line)] bg-[var(--color-paper)] px-3 py-2"
              />
              <div className="flex gap-2">
                <Button
                  variant="primary"
                  disabled={reviewBusy || clarificationQuestion.trim() === ''}
                  onClick={() => void submitClarification()}
                >
                  Send
                </Button>
                <Button
                  variant="secondary"
                  disabled={reviewBusy}
                  onClick={() => setClarifying(false)}
                >
                  Cancel
                </Button>
              </div>
            </div>
          )}

          {clarifications.length === 0 ? (
            <p className="text-sm text-[var(--color-ink-muted)]">No clarifications yet.</p>
          ) : (
            <ul className="space-y-3 text-sm">
              {clarifications.map((clarification) => (
                <li
                  key={clarification.id}
                  className="space-y-2 border-b border-[var(--color-line)] pb-3 last:border-none last:pb-0"
                >
                  <p>
                    <span className="font-medium">{clarification.requestedBy.displayName}</span>
                    {attributionNote(clarification.requestedBy)} asked: {clarification.question}
                  </p>
                  <p className="text-xs text-[var(--color-ink-muted)]">
                    Status: {clarification.status.replace(/_/g, ' ')}
                  </p>
                  {clarification.response !== null && (
                    <p>
                      <span className="font-medium">{clarification.respondedBy?.displayName}</span>
                      {clarification.respondedBy && attributionNote(clarification.respondedBy)}{' '}
                      answered: {clarification.response}
                    </p>
                  )}
                  {clarification.status === 'open' && respondingId !== clarification.id && (
                    <Button
                      variant="secondary"
                      disabled={reviewBusy}
                      onClick={() => setRespondingId(clarification.id)}
                    >
                      Respond
                    </Button>
                  )}
                  {respondingId === clarification.id && (
                    <div className="space-y-2">
                      <label
                        htmlFor={`response-${clarification.id}`}
                        className="mb-1 block text-sm font-medium"
                      >
                        Response <span aria-hidden="true">*</span>
                        <span className="sr-only">(required)</span>
                      </label>
                      <textarea
                        id={`response-${clarification.id}`}
                        required
                        rows={2}
                        maxLength={4000}
                        value={responseText}
                        onChange={(event) => setResponseText(event.target.value)}
                        className="w-full rounded border border-[var(--color-line)] bg-[var(--color-paper)] px-3 py-2"
                      />
                      <div className="flex gap-2">
                        <Button
                          variant="primary"
                          disabled={reviewBusy || responseText.trim() === ''}
                          onClick={() => void submitResponse(clarification.id)}
                        >
                          Send response
                        </Button>
                        <Button
                          variant="secondary"
                          disabled={reviewBusy}
                          onClick={() => setRespondingId(null)}
                        >
                          Cancel
                        </Button>
                      </div>
                    </div>
                  )}
                  {clarification.status === 'answered' && (
                    <Button
                      variant="primary"
                      disabled={reviewBusy}
                      onClick={() => void closeClarification(clarification.id)}
                    >
                      Close and resume review
                    </Button>
                  )}
                </li>
              ))}
            </ul>
          )}
        </Card>
      </section>

      <section aria-labelledby="links-heading">
        <h2 id="links-heading" className="mb-3 text-lg font-semibold">
          Related evidence
        </h2>
        {linkError !== null && <ErrorNotice message={linkError} />}
        <Card className="space-y-4">
          {links.length === 0 ? (
            <p className="text-sm text-[var(--color-ink-muted)]">No related evidence linked yet.</p>
          ) : (
            <ul className="space-y-2 text-sm">
              {links.map((link) => {
                const otherId =
                  link.fromEvidenceId === evidenceId ? link.toEvidenceId : link.fromEvidenceId;
                const direction = link.fromEvidenceId === evidenceId ? '→' : '←';
                return (
                  <li key={link.id} className="flex flex-wrap items-center justify-between gap-2">
                    <span>
                      {LINK_TYPE_LABELS[link.linkType]} {direction}{' '}
                      <Link
                        href={`/workspaces/${workspaceId}/sessions/${sessionId}/evidence/${otherId}`}
                        className="underline"
                      >
                        {otherId}
                      </Link>
                      {link.note !== null && (
                        <span className="text-[var(--color-ink-muted)]"> — {link.note}</span>
                      )}
                    </span>
                    <button
                      type="button"
                      disabled={linkBusy}
                      onClick={() => void removeLink(link.id)}
                      className="text-xs text-red-700 underline dark:text-red-400"
                    >
                      Remove
                    </button>
                  </li>
                );
              })}
            </ul>
          )}

          <div className="space-y-3 border-t border-[var(--color-line)] pt-4">
            <div className="grid gap-3 sm:grid-cols-2">
              <div>
                <label htmlFor="linkType" className="mb-1 block text-sm font-medium">
                  Relationship
                </label>
                <select
                  id="linkType"
                  value={linkType}
                  onChange={(event) =>
                    setLinkType(event.target.value as (typeof EVIDENCE_LINK_TYPES)[number])
                  }
                  className="w-full rounded border border-[var(--color-line)] bg-[var(--color-paper)] px-3 py-2"
                >
                  {EVIDENCE_LINK_TYPES.map((type) => (
                    <option key={type} value={type}>
                      {LINK_TYPE_LABELS[type]}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label htmlFor="linkTargetId" className="mb-1 block text-sm font-medium">
                  Related evidence id
                </label>
                <input
                  id="linkTargetId"
                  value={linkTargetId}
                  onChange={(event) => setLinkTargetId(event.target.value)}
                  placeholder="Paste the other evidence's id"
                  className="w-full rounded border border-[var(--color-line)] bg-[var(--color-paper)] px-3 py-2"
                />
              </div>
            </div>
            <div>
              <label htmlFor="linkNote" className="mb-1 block text-sm font-medium">
                Note (optional)
              </label>
              <input
                id="linkNote"
                value={linkNote}
                onChange={(event) => setLinkNote(event.target.value)}
                className="w-full rounded border border-[var(--color-line)] bg-[var(--color-paper)] px-3 py-2"
              />
            </div>
            <Button
              variant="secondary"
              disabled={linkBusy || linkTargetId.trim() === ''}
              onClick={() => void createLink()}
            >
              {linkBusy ? 'Linking…' : 'Add link'}
            </Button>
          </div>
        </Card>
      </section>

      <section aria-labelledby="history-heading">
        <h2 id="history-heading" className="mb-3 text-lg font-semibold">
          History
        </h2>
        {history.length === 0 ? (
          <Card>
            <p className="text-sm text-[var(--color-ink-muted)]">No history yet.</p>
          </Card>
        ) : (
          <Card>
            <ol className="space-y-2 text-sm">
              {history.map((event) => (
                <li key={event.id} className="flex flex-wrap items-baseline justify-between gap-2">
                  <span>{event.action}</span>
                  <span className="text-xs text-[var(--color-ink-muted)]">
                    {new Date(event.occurredAt).toLocaleString()}
                  </span>
                </li>
              ))}
            </ol>
          </Card>
        )}
      </section>
    </div>
  );
}
