/**
 * Session issuance and validation.
 *
 * The opaque session token is never itself persisted — only its SHA-256
 * hash, the same reasoning as never storing a password.
 */

import { Injectable } from '@nestjs/common';
import { randomBytes, randomUUID } from 'node:crypto';

import { isClosedThere } from '../identity-provider/changes.js';
import { PrismaService } from '../infrastructure/prisma.service.js';
import { sha256 } from '../infrastructure/hashing.js';

export interface IssuedSession {
  readonly token: string;
  readonly expiresAt: Date;
}

/** The sign-in a session came from, and when the provider last checked who it was. */
export interface SessionOrigin {
  readonly identityLinkId: string;
  readonly authenticatedAt: Date | null;
}

/**
 * "Unknown" (no such token — never issued, or already signed out) and
 * "expired" (a real session, but past `expiresAt`) are different situations
 * for a caller like `CurrentUserController` to explain to a user, even
 * though both mean "not currently signed in". `resolveUserId` collapses
 * them for callers (`SessionAuthenticator`) that only need a yes/no.
 */
export type SessionLookupResult =
  | { readonly status: 'valid'; readonly userId: string; readonly sessionId: string }
  | { readonly status: 'not_found' }
  | { readonly status: 'expired' };

@Injectable()
export class SessionService {
  constructor(private readonly prisma: PrismaService) {}

  async issue(userId: string, ttlMinutes: number, from?: SessionOrigin): Promise<IssuedSession> {
    const token = randomBytes(32).toString('base64url');
    const expiresAt = new Date(Date.now() + ttlMinutes * 60_000);

    await this.prisma.authSession.create({
      data: {
        id: randomUUID(),
        tokenHash: sha256(token),
        userId,
        ...from,
        expiresAt,
      },
    });

    return { token, expiresAt };
  }

  async resolveSession(rawToken: string): Promise<SessionLookupResult> {
    const session = await this.prisma.authSession.findUnique({
      where: { tokenHash: sha256(rawToken) },
      select: {
        ...{ id: true, userId: true, expiresAt: true },
        identityLink: { select: { provider: true, providerSubject: true } },
      },
    });

    if (session === null) return { status: 'not_found' };
    if (session.expiresAt.getTime() < Date.now()) return { status: 'expired' };
    // It was ended when that identity was closed. One that was just then being issued was not.
    if (await isClosedThere(this.prisma, session.identityLink)) return { status: 'not_found' };
    return { status: 'valid', userId: session.userId, sessionId: session.id };
  }

  /** Returns the session's user id, or `null` if the token is unknown or expired. */
  async resolveUserId(rawToken: string): Promise<string | null> {
    const result = await this.resolveSession(rawToken);
    return result.status === 'valid' ? result.userId : null;
  }

  async revoke(rawToken: string): Promise<void> {
    // Deleting a row that may not exist (already expired, already signed
    // out elsewhere) is not an error — sign-out is idempotent by design.
    await this.prisma.authSession.deleteMany({ where: { tokenHash: sha256(rawToken) } });
  }
}
