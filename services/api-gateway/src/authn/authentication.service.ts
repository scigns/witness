import { ROLE_GRANTS } from '../authz/role-grants.js';
import { validateApplicationReturnPath } from './application-return-path.js';
/**
 * Authentication orchestration — sign-in, callback, current-user, sign-out.
 *
 * The steps `BUILD_ROADMAP.md` Milestone 1.3 names for an authenticated
 * identity happen here, in order: verify external identity
 * (`IdentityProviderPort`), resolve the Witness user (`resolveWitnessUser`),
 * verify account state (`assertAccountAccessible`), issue a session.
 * Membership and role-assignment resolution for a *specific* scope happen
 * per-request in `SessionAuthenticator`, not here — this service's job ends
 * at "who is this person and are they allowed to hold a session at all".
 */

import { Injectable, Logger } from '@nestjs/common';
import { randomUUID } from 'node:crypto';

import {
  activateAccount,
  assertAccountAccessible,
  holdOrganisationInvitation,
  isInGoodStanding,
  mayTakeUpInvitation,
  isWorkspaceAccessRestricted,
  PERSONAL_WORKSPACE_NAME,
  linkIdentity,
  normaliseEmail,
  recordSignIn,
  toIdentityLinkId,
  toOrganisationId,
  toOrganisationMembershipId,
  toUserId,
  transitionOrganisationMembership,
  updateOwnProfile,
  type AccountState,
  type Actor,
  type OrganisationMembership,
  type IdentityLink,
  type MembershipState,
  type User,
  type WitnessRole,
  type WorkspaceStanding,
} from '@witness/domain';
import type {
  CurrentUserView,
  CurrentUserWorkspaceView,
  UpdateOwnProfileRequest,
} from '@witness/contracts';

import type { Principal } from '../authz/authorization.port.js';
import type { Prisma } from '@prisma/client';

import { canAnswerForInvitation } from '../infrastructure/institutional-authority.helper.js';
import { lockOrganisationMembership } from '../infrastructure/membership-lock.helper.js';
import { PrismaService } from '../infrastructure/prisma.service.js';
import { appendAuditEvent } from '../infrastructure/audit.helper.js';
import { resolveActor } from '../infrastructure/actor.helper.js';
import { notificationAddress, verifiedAddresses } from '../infrastructure/addresses.helper.js';
import { wasInvitedByAnOrganisation } from '../infrastructure/sign-in-independence.helper.js';
import {
  reachesMembership,
  reachesWorkspaceMembership,
  requireWholeAccount,
  signInReach,
} from '../infrastructure/sign-in-reach.helper.js';
import {
  IdentityProviderPort,
  type SignInPrompt,
  type VerifiedIdentity,
} from './identity-provider.port.js';
import type { IdentityProviderGate } from '../identity-provider/identity-provider-gate.js';
import { SessionService, type IssuedSession } from './session.service.js';
import { normalisedAddress, SignInsService } from './sign-ins.service.js';
import {
  codeChallengeFor,
  generateCodeVerifier,
  generateNonce,
  generateState,
} from './pkce.helper.js';

export class AuthenticationDeniedError extends Error {
  constructor(
    message: string,
    public readonly reason:
      | 'unknown_identity'
      | 'identity_retired'
      | 'account_suspended'
      | 'account_deactivated'
      | 'invalid_callback'
      | 'invitation_paused'
      | 'sign_in_closed',
  ) {
    super(message);
    this.name = 'AuthenticationDeniedError';
  }
}

const signInClosed = () =>
  new AuthenticationDeniedError(
    'The identity provider cannot be relied on at present.',
    'sign_in_closed',
  );

const LOGIN_ATTEMPT_TTL_MINUTES = 10;

/**
 * Duck-typed check for Prisma's `PrismaClientKnownRequestError` with code
 * `P2025` ("record to delete/update does not exist"), deliberately without
 * importing `Prisma` from `@prisma/client` as a runtime value. That import
 * only resolves once `prisma generate` has produced the generated client on
 * disk — true for every build, but not guaranteed before this package's own
 * unit tests run (they exercise this service against a hand-rolled fake
 * Prisma, never a real `PrismaClient`), so requiring it here would make
 * `handleCallback` untestable without a generation step tests have no other
 * reason to depend on.
 */
function isRecordNotFoundError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { code: unknown }).code === 'P2025'
  );
}

/** The "who signed this action" principal used for the system-attributed steps of sign-in itself. */
const SIGN_IN_SYSTEM_PRINCIPAL: Principal = {
  subject: 'system:authentication',
  displayName: 'Witness Authentication',
  kind: 'system',
  roles: [],
};

@Injectable()
export class AuthenticationService {
  private readonly logger = new Logger(AuthenticationService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly identityProvider: IdentityProviderPort,
    private readonly sessions: SessionService,
    private readonly redirectUri: string,
    private readonly sessionTtlMinutes: number,
    private readonly signIns: SignInsService = new SignInsService(prisma),
    private readonly gate: Pick<IdentityProviderGate, 'isOpen' | 'vouchesFor'> | null = null,
  ) {}

  /** Nobody is sent to a provider that may be an old copy: not to sign in, nor to reset a password. */
  private async requireOpen(): Promise<void> {
    if (this.gate !== null && !(await this.gate.isOpen())) throw signInClosed();
  }

  /** `adding` is somebody adding a sign-in to their own account, not signing in. */
  async startLogin(
    prompt?: SignInPrompt,
    returnPath?: string,
    adding?: { readonly linkingSessionId: string; readonly linkingPersonal: boolean },
  ): Promise<{ redirectUrl: string }> {
    const safeReturnPath = validateApplicationReturnPath(returnPath);
    await this.requireOpen();
    const state = generateState();
    const nonce = generateNonce();
    const codeVerifier = generateCodeVerifier();
    const codeChallenge = codeChallengeFor(codeVerifier);

    // Opportunistic cleanup: `GET /api/v1/auth/login` is unauthenticated, so
    // this table would otherwise grow without bound from abandoned attempts
    // (nobody ever completed the callback) as well as merely-expired ones.
    // A dedicated scheduled job is documented for production (see
    // docs/engineering/DEVELOPER_ONBOARDING.md) — this keeps the table
    // bounded even without one, at the cost of one small indexed delete per
    // sign-in start.
    await this.prisma.authLoginAttempt.deleteMany({ where: { expiresAt: { lt: new Date() } } });

    await this.prisma.authLoginAttempt.create({
      data: {
        state,
        nonce,
        codeVerifier,
        redirectUri: this.redirectUri,
        returnPath: safeReturnPath,
        ...adding,
        expiresAt: new Date(Date.now() + LOGIN_ATTEMPT_TTL_MINUTES * 60_000),
      },
    });

    const request = await this.identityProvider.buildAuthorizationRequest({
      state,
      nonce,
      codeChallenge,
      redirectUri: this.redirectUri,
      ...(prompt === undefined ? {} : { prompt }),
    });

    return { redirectUrl: request.url };
  }

  async startPasswordRecovery(): Promise<{ redirectUrl: string }> {
    await this.requireOpen();
    const state = generateState();
    const nonce = generateNonce();
    const codeVerifier = generateCodeVerifier();
    const codeChallenge = codeChallengeFor(codeVerifier);

    await this.prisma.authLoginAttempt.deleteMany({ where: { expiresAt: { lt: new Date() } } });
    await this.prisma.authLoginAttempt.create({
      data: {
        state,
        nonce,
        codeVerifier,
        redirectUri: this.redirectUri,
        expiresAt: new Date(Date.now() + LOGIN_ATTEMPT_TTL_MINUTES * 60_000),
      },
    });

    return {
      redirectUrl: await this.identityProvider.buildPasswordResetUrl({
        state,
        nonce,
        codeChallenge,
        redirectUri: this.redirectUri,
      }),
    };
  }

  /** Signs somebody in, unless they were adding a sign-in: they already are, so `token` is `null`. */
  async handleCallback(
    code: string,
    state: string,
    currentToken: string | null = null,
  ): Promise<(IssuedSession | { readonly token: null }) & { returnPath: string }> {
    if (code.trim() === '' || state.trim() === '') {
      throw new AuthenticationDeniedError('Missing code or state.', 'invalid_callback');
    }

    // Single-use, consumed atomically: the DELETE *is* the claim. `findUnique`
    // followed by a separate `delete` would let two concurrent callbacks
    // carrying the same `state` both read the row before either deleted it,
    // and both would then proceed to code exchange. Only the caller whose
    // DELETE actually removes a row may continue — a losing concurrent
    // caller, or a replay after the row is already gone, gets Prisma's
    // "record not found" (P2025), which reads identically to "never existed".
    const attempt = await this.prisma.authLoginAttempt
      .delete({ where: { state } })
      .catch((error: unknown) => {
        if (isRecordNotFoundError(error)) return null;
        throw error;
      });

    if (attempt === null || attempt.expiresAt.getTime() < Date.now()) {
      throw new AuthenticationDeniedError(
        'Unknown or expired sign-in attempt.',
        'invalid_callback',
      );
    }

    let idToken: string;
    try {
      const exchanged = await this.identityProvider.exchangeCode({
        code,
        codeVerifier: attempt.codeVerifier,
        redirectUri: attempt.redirectUri,
      });
      idToken = exchanged.idToken;
    } catch (error) {
      this.logger.warn(`Code exchange failed: ${error instanceof Error ? error.message : error}`);
      throw new AuthenticationDeniedError('Could not complete sign-in.', 'invalid_callback');
    }

    let verified;
    try {
      verified = await this.identityProvider.verifyIdToken(idToken, attempt.nonce);
    } catch (error) {
      this.logger.warn(
        `ID token verification failed: ${error instanceof Error ? error.message : error}`,
      );
      throw new AuthenticationDeniedError(
        'Could not verify the signed-in identity.',
        'invalid_callback',
      );
    }

    // Before anything is done with it, whether to sign in or to add one.
    const { sessionId: session, subject } = verified;
    if (this.gate !== null && !(await this.gate.vouchesFor({ session, subject }))) {
      throw signInClosed();
    }

    if (attempt.linkingSessionId != null) {
      const startedAt = new Date(attempt.expiresAt.getTime() - LOGIN_ATTEMPT_TTL_MINUTES * 60_000);
      const result = await this.signIns.add({
        sessionId: attempt.linkingSessionId,
        sessionToken: currentToken,
        provider: this.identityProvider.provider,
        verified,
        personal: attempt.linkingPersonal ?? false,
        startedAt,
      });
      return { token: null, returnPath: `/profile?signIn=${result}` };
    }

    const user = await this.resolveWitnessUser(verified);

    try {
      assertAccountAccessible(user.accountState as AccountState);
    } catch {
      await this.auditDenial(user.id, user.accountState);
      throw new AuthenticationDeniedError(
        user.accountState === 'suspended'
          ? 'This account has been suspended and cannot sign in.'
          : 'This account has been deactivated and cannot sign in.',
        user.accountState === 'suspended' ? 'account_suspended' : 'account_deactivated',
      );
    }

    return {
      ...(await this.sessions.issue(user.id, this.sessionTtlMinutes, {
        identityLinkId: user.linkId,
        authenticatedAt: verified.authenticatedAt,
      })),
      returnPath: validateApplicationReturnPath(attempt.returnPath),
    };
  }

  /**
   * Resolve a verified external identity to a Witness user — an existing
   * link, or a controlled first-sign-in activation, never an auto-created
   * account.
   */
  private async resolveWitnessUser(
    verified: VerifiedIdentity,
  ): Promise<{ id: string; accountState: string; linkId: string }> {
    const existingLinkRow = await this.prisma.identityLink.findUnique({
      where: {
        provider_providerSubject: {
          provider: this.identityProvider.provider,
          providerSubject: verified.subject,
        },
      },
    });

    if (existingLinkRow !== null) {
      const link: IdentityLink = {
        id: toIdentityLinkId(existingLinkRow.id),
        userId: toUserId(existingLinkRow.userId),
        provider: existingLinkRow.provider,
        providerSubject: existingLinkRow.providerSubject,
        linkedAt: existingLinkRow.linkedAt,
        lastSignInAt: existingLinkRow.lastSignInAt,
      };
      const updated = recordSignIn(link, new Date());

      await this.prisma.identityLink.update({
        where: { id: existingLinkRow.id },
        data: { lastSignInAt: updated.lastSignInAt },
      });
      const user = await this.prisma.user.findUniqueOrThrow({
        where: { id: existingLinkRow.userId },
      });
      const address = verified.emailVerified ? normalisedAddress(verified.email) : null;
      if (verified.email === null) {
        // Saying nothing about an address is not saying that it has gone. It
        // stays this account's, and is not used until there is word of it.
        await this.signIns.withholdAddress(existingLinkRow.userId, existingLinkRow.id);
      } else if (
        (address === null || user.accountState === 'active') &&
        (address !== existingLinkRow.email || !existingLinkRow.emailConfirmed)
      ) {
        // One it no longer vouches for goes, whatever the account's state.
        await this.signIns.recordAddress(existingLinkRow.userId, existingLinkRow.id, address);
      }
      const held = await this.prisma.organisationMembership.count({
        where: { userId: user.id, state: 'on_hold' },
      });
      if (held > 0 && user.accountState === 'active') {
        const actor = await resolveActor(this.prisma, {
          subject: `user:${user.id}`,
          displayName: user.displayName,
          kind: 'human',
          roles: [],
        });
        await this.prisma.$transaction(async (tx) => {
          // As they are once nothing else can change them.
          await tx.$queryRaw`SELECT 1 FROM "witness_user" WHERE "id" = ${user.id}::uuid FOR UPDATE`;
          const { accountState } = await tx.user.findUniqueOrThrow({ where: { id: user.id } });
          const link = await tx.identityLink.findFirst({
            where: { id: existingLinkRow.id, userId: user.id, emailConfirmed: true },
            select: { id: true, email: true },
          });
          if (accountState !== 'active' || link === null || link.email === null) return;
          const signIn = { id: link.id, email: link.email };
          await this.settleOrganisationInvitations(tx, user.id, signIn, false, actor, new Date());
        });
      }
      return { id: user.id, accountState: user.accountState, linkId: existingLinkRow.id };
    }

    // Removed from an account at some time. Whoever proves it now may only
    // have the old password, a session, or the mailbox its reset goes to, so
    // it opens nothing again, however long ago that was.
    const identity = {
      provider: this.identityProvider.provider,
      providerSubject: verified.subject,
    };
    if (
      (await this.prisma.retiredIdentity.findUnique({
        where: { provider_providerSubject: identity },
      })) !== null
    ) {
      throw new AuthenticationDeniedError(
        'This identity was removed from a Witness account.',
        'identity_retired',
      );
    }

    // No existing link. Controlled first-sign-in activation only: the email
    // must be verified by the provider (never trust an unverified email as
    // a linking key) and must match an *invited* user an administrator
    // already registered. Anything else is an unknown identity — Witness
    // never creates a user here, and never links onto an account that is
    // not currently `invited` without an existing link (BUILD_ROADMAP.md:
    // "do not automatically create unrestricted users").
    if (verified.email === null || !verified.emailVerified) {
      throw new AuthenticationDeniedError(
        'No Witness account is linked to this identity, and it has no verified email to ' +
          'match against an invited account.',
        'unknown_identity',
      );
    }

    const candidateRow = await this.prisma.user.findUnique({
      where: { email: normaliseEmail(verified.email) },
    });

    if (
      candidateRow === null ||
      candidateRow.email === null ||
      candidateRow.accountState !== 'invited'
    ) {
      throw new AuthenticationDeniedError(
        'No Witness account is linked to this identity, and no invited account matches its email.',
        'unknown_identity',
      );
    }

    const invited = { id: candidateRow.id, email: candidateRow.email };
    const now = new Date();
    const actor = await resolveActor(this.prisma, {
      // The account being linked, not the provider's subject: otherwise a
      // person's first sign-in and everything after it are two actors.
      subject: `user:${candidateRow.id}`,
      displayName: candidateRow.displayName,
      kind: 'human',
      roles: [],
    });

    const candidate: User = {
      id: toUserId(candidateRow.id),
      email: invited.email,
      displayName: candidateRow.displayName,
      bio: candidateRow.bio,
      accountState: 'invited',
      createdAt: candidateRow.createdAt,
      updatedAt: candidateRow.updatedAt,
    };

    const linkOutcome = linkIdentity({
      id: toIdentityLinkId(randomUUID()),
      userId: candidate.id,
      provider: this.identityProvider.provider,
      providerSubject: verified.subject,
      linkedBy: actor,
      at: now,
    });

    const activationOutcome = activateAccount(candidate, actor, now);

    await this.prisma.$transaction(async (tx) => {
      // Two people may both have verified the address, one after the other.
      await tx.$queryRaw`SELECT 1 FROM "witness_user" WHERE "id" = ${candidateRow.id}::uuid FOR UPDATE`;
      const still = await tx.user.findUnique({
        where: { id: candidateRow.id },
        select: { email: true, accountState: true },
      });
      if (still?.accountState !== 'invited' || still.email !== invited.email) {
        throw new AuthenticationDeniedError(
          'That invitation has just been taken up.',
          'unknown_identity',
        );
      }
      const signIn = { id: linkOutcome.link.id, email: invited.email };
      await this.settleOrganisationInvitations(tx, invited.id, signIn, true, actor, now);
      await tx.identityLink.create({
        data: {
          id: linkOutcome.link.id,
          provider: linkOutcome.link.provider,
          providerSubject: linkOutcome.link.providerSubject,
          userId: linkOutcome.link.userId,
          email: invited.email,
          institutional: await wasInvitedByAnOrganisation(tx, invited.email),
          linkedAt: linkOutcome.link.linkedAt,
          lastSignInAt: linkOutcome.link.lastSignInAt,
        },
      });
      await appendAuditEvent(tx, 'identity_link', linkOutcome.link.id, linkOutcome.event, now);
      await tx.organisationMembership.updateMany({
        where: { userId: candidateRow.id, identityLinkId: null },
        data: { identityLinkId: linkOutcome.link.id },
      });

      await tx.user.update({
        where: { id: candidateRow.id },
        data: { accountState: 'active', updatedAt: now },
      });
      await appendAuditEvent(tx, 'user', candidateRow.id, activationOutcome.event, now);
    });

    return { id: candidateRow.id, accountState: 'active', linkId: linkOutcome.link.id };
  }

  /**
   * Signing in is how an organisation invitation is taken up, and each one is
   * judged on its own: activating the account through one institution must not
   * admit the person to another whose invitation nobody can answer for. Those
   * go on hold, which gives no access, and are looked at again at every
   * sign-in. With nothing else to sign in for, the account stays unactivated.
   *
   * It is taken up only by the sign-in it was given to, with the address it
   * was sent to, both as they are now. Another address on the account, however
   * well verified, says nothing about this one.
   */
  private async settleOrganisationInvitations(
    tx: Prisma.TransactionClient,
    userId: string,
    signIn: { readonly id: string; readonly email: string },
    firstSignIn: boolean,
    actor: Actor,
    at: Date,
  ): Promise<void> {
    const waiting = await tx.organisationMembership.findMany({
      where: {
        userId,
        state: { in: firstSignIn ? ['invited', 'on_hold', 'active'] : ['on_hold'] },
      },
      orderBy: { id: 'asc' },
    });
    if (waiting.length === 0) return;
    const notifications = await tx.invitationNotification.findMany({
      where: { userId },
      select: { membershipId: true, accountableUserId: true, recipientEmail: true },
    });
    const sent = new Map(notifications.map((n) => [n.membershipId, n]));

    const answered = new Map<string, boolean>();
    for (const { id, organisationId, state, identityLinkId } of waiting) {
      const invitation = sent.get(id);
      const isForThis =
        (identityLinkId === null || identityLinkId === signIn.id) &&
        (invitation === undefined || normalisedAddress(invitation.recipientEmail) === signIn.email);
      // Nobody recorded is never guessed at (ADR-0035): it needs ratifying.
      const issuer = invitation?.accountableUserId ?? null;
      const issuerMayAnswer =
        issuer === null ? null : await canAnswerForInvitation(tx, { organisationId }, issuer);
      answered.set(id, isForThis && mayTakeUpInvitation(state as MembershipState, issuerMayAnswer));
    }

    if (
      firstSignIn &&
      ![...answered.values()].includes(true) &&
      !(await this.hasUsableWorkspaceInvitation(tx, signIn.email, at))
    ) {
      throw new AuthenticationDeniedError(
        'Nobody who can act for the organisation answers for this invitation at present.',
        'invitation_paused',
      );
    }

    for (const { id } of waiting) {
      const admit = answered.get(id) === true;
      // Decided from the locked row, so it cannot write over a cancellation.
      await lockOrganisationMembership(tx, id);
      const row = await tx.organisationMembership.findUniqueOrThrow({ where: { id } });
      const membership: OrganisationMembership = {
        id: toOrganisationMembershipId(row.id),
        organisationId: toOrganisationId(row.organisationId),
        userId: toUserId(row.userId),
        state: row.state as MembershipState,
        createdAt: row.createdAt,
        updatedAt: row.updatedAt,
      };
      if (admit ? membership.state !== 'on_hold' : !isInGoodStanding(membership.state)) {
        continue;
      }
      const outcome = admit
        ? transitionOrganisationMembership(membership, 'active', actor, at)
        : holdOrganisationInvitation(membership, actor, at);
      await tx.organisationMembership.update({
        where: { id },
        data: {
          state: outcome.membership.state,
          ...(admit && !firstSignIn ? { identityLinkId: signIn.id } : {}),
          updatedAt: at,
        },
      });
      await appendAuditEvent(tx, 'organisation_membership', id, outcome.event, at);
    }
  }

  private async hasUsableWorkspaceInvitation(
    tx: Prisma.TransactionClient,
    email: string,
    at: Date,
  ): Promise<boolean> {
    const invitations = await tx.workspaceInvitation.findMany({
      where: { invitedEmail: email, status: 'pending', expiresAt: { gt: at } },
      select: {
        organisationId: true,
        workspaceId: true,
        inviterId: true,
        accountableUserId: true,
      },
      orderBy: { id: 'asc' },
    });
    for (const invitation of invitations) {
      const answers = invitation.accountableUserId ?? invitation.inviterId;
      if (await canAnswerForInvitation(tx, invitation, answers)) return true;
    }
    return false;
  }

  private async auditDenial(userId: string, accountState: string): Promise<void> {
    const actor = await resolveActor(this.prisma, SIGN_IN_SYSTEM_PRINCIPAL);

    await this.prisma.$transaction(async (tx) => {
      await appendAuditEvent(
        tx,
        'user',
        userId,
        { action: 'authentication.denied', actor, metadata: { accountState } },
        new Date(),
      );
    });
  }

  async signOut(sessionToken: string): Promise<void> {
    await this.sessions.revoke(sessionToken);
  }

  /**
   * The signed-in user's own identity plus only what they actually have
   * access to — organisations and workspaces they hold a membership in
   * good standing for, never the full catalog.
   *
   * A *session token* can outlive the account it belongs to becoming
   * suspended or deactivated after sign-in — `SessionService` only checks
   * token validity and expiry, not account state. Distinguishing that case
   * here (rather than silently returning the view, or collapsing it into
   * the same "not signed in" response as a missing session) is what lets
   * `CurrentUserController` tell a suspended user something true instead of
   * a generic "sign in again".
   */
  async getCurrentUser(userId: string, sessionId: string): Promise<CurrentUserResult> {
    const user = await this.prisma.user.findUnique({ where: { id: userId } });
    if (user === null) return { status: 'not_found' };
    if (user.accountState === 'suspended') return { status: 'suspended' };
    if (user.accountState === 'deactivated') return { status: 'deactivated' };

    const reach = await signInReach(this.prisma, userId, sessionId);
    if (reach === null) return { status: 'signed_out' };
    // A work sign-in is told its own address, and not that there are others.
    const addresses = reach.limited
      ? await this.addressOf(reach.signInId)
      : await verifiedAddresses(this.prisma, userId);
    const [organisationMemberships, workspaceMemberships, roleAssignments] = await Promise.all([
      this.prisma.organisationMembership.findMany({
        where: { userId },
        include: { organisation: true },
      }),
      this.prisma.workspaceMembership.findMany({
        where: { userId },
        include: {
          workspace: {
            include: { organisation: { select: { name: true, personalOwnerId: true } } },
          },
        },
      }),
      // One role per (user, organisation) and one per (user, workspace) —
      // the `RoleAssignment` domain invariant guarantees at most one row
      // each, so a plain map (not a multi-value structure) is enough.
      this.prisma.roleAssignment.findMany({
        where: { userId },
        select: { role: true, scopeType: true, organisationId: true, workspaceId: true },
      }),
    ]);

    const roleByOrganisation = new Map(
      roleAssignments
        .filter((a) => a.organisationId !== null)
        .map((a) => [a.organisationId as string, a.role as WitnessRole]),
    );
    const roleByWorkspace = new Map(
      roleAssignments
        .filter((a) => a.workspaceId !== null)
        .map((a) => [a.workspaceId as string, a.role as WitnessRole]),
    );

    // Organisations this user is a member of in good standing — the second
    // of the two conditions (alongside holding a role there at all)
    // `tiersForWorkspace` requires before letting an organisation-scoped
    // assignment cascade to a workspace. A `RoleAssignment` row can outlive
    // its backing membership being suspended or revoked (nothing deletes
    // it), so `roleByOrganisation` alone is not enough to know whether that
    // assignment is actually live — every fallback to it below must also
    // check this set, exactly as the real authorization decision does.
    const goodStandingOrganisationIds = new Set(
      organisationMemberships
        .filter((m) => isInGoodStanding(m.state as MembershipState) && reachesMembership(reach, m))
        .map((m) => m.organisation.id),
    );

    /** The org-scoped role for `organisationId`, or `null` if there is none or its membership isn't live. */
    const cascadedRoleFor = (organisationId: string): WitnessRole | null =>
      goodStandingOrganisationIds.has(organisationId)
        ? (roleByOrganisation.get(organisationId) ?? null)
        : null;

    const now = new Date();
    const organisationStates = new Map(
      organisationMemberships.map((m) => [m.organisation.id, m.state as MembershipState]),
    );
    const standingOf = (m: (typeof workspaceMemberships)[number]): WorkspaceStanding => ({
      state: m.state as MembershipState,
      expiresAt: m.expiresAt,
      affiliationType: m.affiliationType,
      organisationState: organisationStates.get(m.workspace.organisationId) ?? null,
    });
    const inOrganisation = new Map(organisationMemberships.map((m) => [m.organisationId, m]));
    const explicitWorkspaces = workspaceMemberships
      .filter(
        (m) =>
          (m.workspace.organisation.personalOwnerId === null || reach.personal) &&
          reachesWorkspaceMembership(
            reach,
            m,
            inOrganisation.get(m.workspace.organisationId) ?? null,
          ),
      )
      .filter((m) => !isWorkspaceAccessRestricted(standingOf(m), now))
      .map((m) => ({
        id: m.workspace.id,
        name: m.workspace.name,
        organisationId: m.workspace.organisationId,
        description: m.workspace.description,
        status: m.workspace.status as CurrentUserWorkspaceView['status'],
        createdAt: m.workspace.createdAt.toISOString(),
        updatedAt: m.workspace.updatedAt.toISOString(),
        version: m.workspace.version,
        // An organisation-scoped `RoleAssignment` grants its holder every
        // action the same tier would grant in any workspace under that
        // organisation (`RoleResolutionService.tiersForWorkspace` — an
        // organisation administrator's, or facilitator's, remit extends to
        // the workspaces under their organisation). A workspace-scoped
        // assignment takes precedence when both exist, matching that same
        // method's union.
        role: roleByWorkspace.get(m.workspace.id) ?? cascadedRoleFor(m.workspace.organisationId),
        // An external collaborator belongs to no organisation listed above,
        // so the host's name has to travel with the workspace itself.
        personal: m.workspace.organisation.personalOwnerId === userId,
        organisationName: hostName(m.workspace.organisation),
        affiliationType: m.affiliationType as CurrentUserWorkspaceView['affiliationType'],
        affiliationLabel: m.affiliationLabel,
        accessExpiresAt: m.expiresAt?.toISOString() ?? null,
      }));
    const explicitWorkspaceIds = new Set(explicitWorkspaces.map((w) => w.id));
    // Must not reappear below through an organisation role (ADR-0035).
    const restrictedWorkspaceIds = new Set(
      workspaceMemberships
        .filter((m) => isWorkspaceAccessRestricted(standingOf(m), now))
        .map((m) => m.workspace.id),
    );

    // Every organisation this user holds a role in AND is a member of in
    // good standing. Without this, a user whose only foothold is an
    // organisation-level role (no individual `WorkspaceMembership` row for
    // any specific workspace) would see an empty `workspaces` list here even
    // though the real authorization decision — computed by that same
    // service, for the exact same role data — already lets them act on
    // every workspace under that organisation. The UI's own permission
    // picture must not be narrower than what the server actually enforces.
    const cascadeOrganisationIds = [...roleByOrganisation.keys()].filter((organisationId) =>
      goodStandingOrganisationIds.has(organisationId),
    );

    const cascadedWorkspaceRows =
      cascadeOrganisationIds.length === 0
        ? []
        : await this.prisma.workspace.findMany({
            where: {
              organisationId: { in: cascadeOrganisationIds },
              ...(reach.personal ? {} : { organisation: { personalOwnerId: null } }),
            },
            include: { organisation: { select: { name: true, personalOwnerId: true } } },
          });

    const cascadedWorkspaces = cascadedWorkspaceRows
      .filter((w) => !explicitWorkspaceIds.has(w.id) && !restrictedWorkspaceIds.has(w.id))
      .map((w) => ({
        id: w.id,
        name: w.name,
        organisationId: w.organisationId,
        description: w.description,
        status: w.status as CurrentUserWorkspaceView['status'],
        createdAt: w.createdAt.toISOString(),
        updatedAt: w.updatedAt.toISOString(),
        version: w.version,
        role: cascadedRoleFor(w.organisationId),
        personal: w.organisation.personalOwnerId === userId,
        organisationName: hostName(w.organisation),
        affiliationType: null,
        affiliationLabel: null,
        accessExpiresAt: null,
      }));

    return {
      status: 'ok',
      view: {
        id: user.id,
        operatorAccess: roleAssignments.some(
          (assignment) =>
            !reach.limited &&
            assignment.scopeType === 'platform' &&
            assignment.organisationId === null &&
            assignment.workspaceId === null &&
            ROLE_GRANTS[assignment.role]?.includes('operator:read'),
        ),
        displayName: user.displayName,
        email: reach.limited
          ? (addresses[0] ?? '')
          : ((await notificationAddress(this.prisma, userId)) ?? ''),
        personalAccess: reach.personal
          ? 'open'
          : reach.lapsed
            ? 'verify_personal_address'
            : reach.lost
              ? 'personal_sign_in_lost'
              : reach.limited
                ? 'use_personal_sign_in'
                : 'set_up_personal_sign_in',
        addresses,
        bio: user.bio,
        accountState: user.accountState as AccountState,
        organisations: organisationMemberships
          .filter(
            (m) =>
              isInGoodStanding(m.state as MembershipState) &&
              reachesMembership(reach, m) &&
              m.organisation.personalOwnerId === null,
          )
          .map((m) => ({
            id: m.organisation.id,
            name: m.organisation.name,
            profile: m.organisation.profile,
            createdAt: m.organisation.createdAt.toISOString(),
            role: roleByOrganisation.get(m.organisation.id) ?? null,
          })),
        workspaces: [...explicitWorkspaces, ...cascadedWorkspaces],
      },
    };
  }

  /**
   * A person editing their own profile. Not gated by `AuthorizationGuard` —
   * same "may describe yourself" reasoning as `getCurrentUser` — so this
   * takes a raw `userId` from the caller's own session, not a `Principal`.
   */
  async updateProfile(
    userId: string,
    sessionId: string,
    input: UpdateOwnProfileRequest,
  ): Promise<CurrentUserResult> {
    const row = await this.prisma.user.findUnique({ where: { id: userId } });
    if (row === null) return { status: 'not_found' };
    if (row.accountState === 'suspended') return { status: 'suspended' };
    if (row.accountState === 'deactivated') return { status: 'deactivated' };
    // Shown everywhere they take part, so not for one employer to write.
    await requireWholeAccount(this.prisma, userId, sessionId);

    const user: User = {
      id: toUserId(row.id),
      email: row.email ?? '',
      displayName: row.displayName,
      bio: row.bio,
      accountState: row.accountState as AccountState,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    };

    const actor = await resolveActor(this.prisma, {
      subject: `user:${userId}`,
      displayName: user.displayName,
      kind: 'human',
      roles: [],
    });
    const now = new Date();
    const outcome = updateOwnProfile(user, input, actor, now);

    await this.prisma.$transaction(async (tx) => {
      await tx.user.update({ where: { id: userId }, data: { bio: outcome.user.bio } });
      await appendAuditEvent(tx, 'user', outcome.user.id, outcome.event, now);
    });

    return this.getCurrentUser(userId, sessionId);
  }

  private async addressOf(signInId: string | null): Promise<string[]> {
    if (signInId === null) return [];
    const link = await this.prisma.identityLink.findUnique({ where: { id: signInId } });
    return link === null || link.email === null || !link.emailConfirmed ? [] : [link.email];
  }
}

/** A personal container has no name of its own to show anyone (ADR-0036). */
function hostName(organisation: { name: string; personalOwnerId: string | null }): string {
  return organisation.personalOwnerId === null ? organisation.name : PERSONAL_WORKSPACE_NAME;
}

/** Discriminated so `CurrentUserController` can map each case to a distinct, honest response. */
export type CurrentUserResult =
  | { readonly status: 'ok'; readonly view: CurrentUserView }
  | { readonly status: 'not_found' }
  /** The session ended while this was being read. */
  | { readonly status: 'signed_out' }
  | { readonly status: 'suspended' }
  | { readonly status: 'deactivated' };
