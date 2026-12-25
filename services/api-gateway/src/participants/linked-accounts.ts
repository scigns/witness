/**
 * Every account a participant has been linked to, not only the current one.
 *
 * Unlinking or reassigning an account does not change what it did while it was
 * linked, so a history that recognised only the current account would name the
 * person behind a pseudonym as soon as the link was changed.
 */

import type { AuditAction } from '@witness/domain';

import { batches } from '../exports/batches.js';
import type { PrismaService } from '../infrastructure/prisma.service.js';

const LINK_CHANGED: AuditAction = 'session_participant.linked_user_changed';
const JOINED: AuditAction = 'session_participant.joined_via_link';

export interface LinkedParticipant {
  readonly id: string;
  readonly linkedUserId: string | null;
}

/** The audit subjects, such as `user:<uuid>`, of every account ever linked to any of them. */
export async function accountsEverLinked(
  db: Pick<PrismaService, 'auditEvent'>,
  participants: readonly LinkedParticipant[],
): Promise<ReadonlySet<string>> {
  const accounts = new Set<string>();
  const add = (userId: string | null | undefined) => {
    if (userId) accounts.add(`user:${userId}`);
  };
  for (const { linkedUserId } of participants) add(linkedUserId);

  for (const ids of batches(participants.map(({ id }) => id))) {
    const events = await db.auditEvent.findMany({
      where: {
        subjectType: 'session_participant',
        subjectId: { in: ids },
        action: { in: [LINK_CHANGED, JOINED] },
      },
      select: { action: true, metadata: true, actor: { select: { subject: true } } },
    });
    for (const { action, metadata, actor } of events) {
      if (action === LINK_CHANGED) {
        const { from, to } = (metadata ?? {}) as { from?: string; to?: string };
        add(from);
        add(to);
      } else if (actor.subject?.startsWith('user:') === true) {
        // Joined by themselves, signed in, so the actor is their own account.
        accounts.add(actor.subject);
      }
    }
  }
  return accounts;
}

/** Whether who this is may be shown only to those who manage participants. */
export function identityIsProtected(participant: {
  readonly identityMode: string;
  readonly identityVisibility: string;
}): boolean {
  return (
    participant.identityVisibility === 'facilitators_only' || participant.identityMode !== 'named'
  );
}
