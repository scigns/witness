/** For tests against PostgreSQL: a sign-in on an existing account, and a live session of it. */

import { randomUUID } from 'node:crypto';

import { SessionService } from '../src/authn/session.service.js';
import type { PrismaService } from '../src/infrastructure/prisma.service.js';

export interface LiveSession {
  readonly userId: string;
  readonly signInId: string;
  readonly sessionId: string;
  readonly token: string;
}

export async function liveSession(
  db: PrismaService,
  userId: string,
  of: { readonly email?: string | null; readonly personal?: boolean } = {},
): Promise<LiveSession> {
  const signInId = randomUUID();
  await db.identityLink.create({
    data: {
      id: signInId,
      userId,
      provider: 'keycloak',
      providerSubject: `live-${signInId}`,
      // A personal one opens nothing without a verified address of its own.
      email: of.email ?? (of.personal === true ? `${signInId}@home.example` : null),
      personal: of.personal ?? false,
      linkedAt: new Date(),
    },
  });
  return { userId, signInId, ...(await anotherSession(db, userId, signInId)) };
}

export async function anotherSession(db: PrismaService, userId: string, signInId: string) {
  const sessions = new SessionService(db);
  const origin = { identityLinkId: signInId, authenticatedAt: new Date() };
  const { token } = await sessions.issue(userId, 30, origin);
  const session = await sessions.resolveSession(token);
  if (session.status !== 'valid') throw new Error(session.status);
  return { sessionId: session.sessionId, token };
}

/** Before deleting the accounts themselves. */
export async function endSignIns(db: PrismaService, userIds: readonly string[]): Promise<void> {
  const mine = { where: { userId: { in: [...userIds] } } };
  await db.authSession.deleteMany(mine);
  await db.identityLink.deleteMany(mine);
}
