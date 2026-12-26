/**
 * Application layer for organisation-scoped user onboarding.
 *
 * `user:create` has always been an admin-tier action (`packages/policy/policy.csv`),
 * but the only route that exercised it — `POST /api/v1/users` — carries no
 * `organisationId`, so `AuthorizationGuard.resolveScope` always resolved it to
 * the *global* scope, which deliberately never grants the admin tier to a real
 * session (`RoleResolutionService.globalGrantTiers`). That left routine
 * onboarding reachable only through `prisma/invite.ts`, an operator script.
 *
 * This service is the organisation-scoped route the admin tier was already
 * entitled to: nested under `/organisations/:organisationId/users`, so
 * `resolveScope` resolves an *organisation* scope, in which
 * `RoleResolutionService.scopedGrantTiers` does include `admin` for an
 * organisation's own administrator. No policy or role-resolution change was
 * needed — only a route that actually carries the scope the grant was always
 * defined against.
 *
 * Mirrors `prisma/invite.ts`'s three-write shape (user, membership, role
 * assignment) but goes through the same domain functions and audit-chain
 * helper every other write-side service in this module uses, so the new
 * membership and role assignment show up in their own subjects' audit
 * history exactly as if an administrator had added an existing user and
 * assigned their role through the two existing endpoints separately.
 */

import { ConflictException, Inject, Injectable, NotFoundException, Optional } from '@nestjs/common';
import { randomUUID } from 'node:crypto';

import {
  addOrganisationMember,
  inviteExistingAccount,
  assignRole,
  createUser,
  isPendingOrganisationInvitation,
  normaliseEmail,
  reinviteOrganisationMember,
  removeRoleAssignment,
  toOrganisationId,
  toOrganisationMembershipId,
  toRoleAssignmentId,
  toUserId,
} from '@witness/domain';
import type { Actor, MembershipState, WitnessRole } from '@witness/domain';
import type { InviteOrganisationUserRequest, OrganisationInvitationView } from '@witness/contracts';

import type { Prisma } from '@prisma/client';

import { PrismaService } from '../infrastructure/prisma.service.js';
import { resolveActor } from '../infrastructure/actor.helper.js';
import {
  assertMayOpenAccount,
  lockAddresses,
  notificationAddress,
  ownerOf,
  signInGivenTo,
} from '../infrastructure/addresses.helper.js';
import { appendAuditEvent } from '../infrastructure/audit.helper.js';
import {
  assertHasNotLeft,
  principalUserId,
  requireInstitutionalAdministrator,
} from '../infrastructure/institutional-authority.helper.js';
import type { Principal } from '../authz/authorization.port.js';
import { MailerService } from '../infrastructure/mailer.js';
import { describeFailure } from '../observability/safe-error.js';
import { WITNESS_CONFIG } from '../tokens.js';
import type { WitnessConfig } from '@witness/config';

function invitationNotPending(): ConflictException {
  return new ConflictException({
    error: { code: 'INVITATION_NOT_PENDING', message: 'This invitation is no longer pending.' },
  });
}

@Injectable()
export class OrganisationInvitationsService {
  constructor(
    private readonly prisma: PrismaService,
    @Optional() private readonly mailer?: MailerService,
    @Optional() @Inject(WITNESS_CONFIG) private readonly config?: WitnessConfig,
  ) {}

  async invite(
    organisationId: string,
    request: InviteOrganisationUserRequest,
    principal: Principal,
  ): Promise<OrganisationInvitationView> {
    const organisation = await this.requireOrganisation(organisationId);

    // Normalise before the duplicate check so 'Name@Example.com' and
    // 'name@example.com' collide here rather than at the unique-constraint
    // violation — same reasoning as `UsersService.create`.
    const email = normaliseEmail(request.email);
    const existing = await this.prisma.user.findUnique({ where: { email } });

    if (existing !== null) {
      const orphanMembership = await this.prisma.organisationMembership.findUnique({
        where: { organisationId_userId: { organisationId, userId: existing.id } },
      });
      // Not attached to this organisation yet and never signed in, or attached
      // by an invitation that was cancelled before they took it up.
      const invitable =
        orphanMembership === null
          ? existing.accountState === 'invited'
          : orphanMembership.state === 'revoked' &&
            !(await this.everBelonged(orphanMembership.id, existing.accountState));
      if (invitable) {
        return this.attachExistingInvitation(
          organisation,
          { ...existing, email },
          orphanMembership,
          request,
          principal,
        );
      }
      throw new ConflictException({
        error: {
          code: 'DUPLICATE_EMAIL',
          message:
            `A user with email '${email}' already has a Witness account. Add them to this ` +
            'organisation with the existing member picker instead — inviting only registers a ' +
            'brand-new account.',
        },
      });
    }

    const actor = await resolveActor(this.prisma, principal);
    const now = new Date();

    const userOutcome = createUser({
      id: toUserId(randomUUID()),
      email: request.email,
      displayName: request.displayName,
      registeredBy: actor,
      registeredAt: now,
    });

    const membershipOutcome = addOrganisationMember({
      id: toOrganisationMembershipId(randomUUID()),
      organisationId: toOrganisationId(organisationId),
      userId: userOutcome.user.id,
      addedBy: actor,
      at: now,
    });

    const roleOutcome = assignRole({
      id: toRoleAssignmentId(randomUUID()),
      userId: userOutcome.user.id,
      role: request.role,
      scope: { type: 'organisation', organisationId: toOrganisationId(organisationId) },
      membershipState: membershipOutcome.membership.state,
      assignedBy: actor,
      at: now,
    });

    const accountableUserId = principalUserId(principal);
    await this.prisma.$transaction(async (tx) => {
      if (accountableUserId !== null) {
        await assertHasNotLeft(tx, organisationId, accountableUserId);
      }
      await lockAddresses(tx, [email]);
      await assertMayOpenAccount(tx, email);
      await tx.user.create({
        data: {
          id: userOutcome.user.id,
          email: userOutcome.user.email,
          displayName: userOutcome.user.displayName,
          accountState: userOutcome.user.accountState,
          createdAt: userOutcome.user.createdAt,
          updatedAt: userOutcome.user.updatedAt,
        },
      });
      await appendAuditEvent(tx, 'user', userOutcome.user.id, userOutcome.event, now);

      await tx.organisationMembership.create({
        data: {
          id: membershipOutcome.membership.id,
          organisationId: membershipOutcome.membership.organisationId,
          userId: membershipOutcome.membership.userId,
          state: membershipOutcome.membership.state,
          createdAt: membershipOutcome.membership.createdAt,
          updatedAt: membershipOutcome.membership.updatedAt,
        },
      });
      await appendAuditEvent(
        tx,
        'organisation_membership',
        membershipOutcome.membership.id,
        membershipOutcome.event,
        now,
      );

      await tx.roleAssignment.create({
        data: {
          id: roleOutcome.assignment.id,
          scopeType: 'organisation',
          organisationId,
          userId: roleOutcome.assignment.userId,
          role: roleOutcome.assignment.role,
          createdAt: roleOutcome.assignment.createdAt,
          updatedAt: roleOutcome.assignment.updatedAt,
        },
      });
      await appendAuditEvent(
        tx,
        'role_assignment',
        roleOutcome.assignment.id,
        roleOutcome.event,
        now,
      );

      await tx.invitationNotification.create({
        data: {
          id: randomUUID(),
          organisationId,
          userId: userOutcome.user.id,
          membershipId: membershipOutcome.membership.id,
          recipientEmail: userOutcome.user.email,
          accountableUserId,
          status: 'pending',
          attemptCount: 0,
          createdAt: now,
          updatedAt: now,
        },
      });
    });

    const notificationStatus = await this.deliver(
      organisationId,
      userOutcome.user.id,
      organisation.name,
      roleOutcome.assignment.role,
      membershipOutcome.membership.id,
      actor,
    );

    return {
      userId: userOutcome.user.id,
      email: userOutcome.user.email,
      displayName: userOutcome.user.displayName,
      accountState: userOutcome.user.accountState,
      organisationId,
      membershipId: membershipOutcome.membership.id,
      role: roleOutcome.assignment.role,
      createdAt: userOutcome.user.createdAt.toISOString(),
      notificationStatus,
      responsibleDisplayName: accountableUserId === null ? null : principal.displayName,
      onHold: false,
      awaitingRatification: accountableUserId === null,
    };
  }

  private async attachExistingInvitation(
    organisation: { id: string; name: string },
    existing: {
      id: string;
      email: string;
      displayName: string;
      accountState: string;
      createdAt: Date;
    },
    cancelled: { id: string; state: string; createdAt: Date; updatedAt: Date } | null,
    request: InviteOrganisationUserRequest,
    principal: Principal,
  ): Promise<OrganisationInvitationView> {
    const actor = await resolveActor(this.prisma, principal);
    const now = new Date();
    const membershipOutcome =
      cancelled === null
        ? inviteExistingAccount({
            id: toOrganisationMembershipId(randomUUID()),
            organisationId: toOrganisationId(organisation.id),
            userId: toUserId(existing.id),
            addedBy: actor,
            at: now,
          })
        : reinviteOrganisationMember(
            {
              id: toOrganisationMembershipId(cancelled.id),
              organisationId: toOrganisationId(organisation.id),
              userId: toUserId(existing.id),
              state: cancelled.state as MembershipState,
              createdAt: cancelled.createdAt,
              updatedAt: cancelled.updatedAt,
            },
            false, // `invite` checked, and a revoked membership cannot change since
            actor,
            now,
          );
    const { membership } = membershipOutcome;
    const roleOutcome = assignRole({
      id: toRoleAssignmentId(randomUUID()),
      userId: toUserId(existing.id),
      role: request.role,
      scope: { type: 'organisation', organisationId: toOrganisationId(organisation.id) },
      // The role waits with the invitation: `on_hold` gives it no effect.
      membershipState: 'invited',
      assignedBy: actor,
      at: now,
    });
    const accountableUserId = principalUserId(principal);
    await this.prisma.$transaction(async (tx) => {
      if (accountableUserId !== null) {
        await assertHasNotLeft(tx, organisation.id, accountableUserId);
      }
      // They may have taken the address off their account a moment ago.
      await lockAddresses(tx, [existing.email]);
      if ((await ownerOf(tx, existing.email)) !== existing.id) throw invitationNotPending();
      const identityLinkId = await signInGivenTo(tx, existing.id);
      if (cancelled === null) {
        await tx.organisationMembership.create({ data: { ...membership, identityLinkId } });
      } else {
        const { count } = await tx.organisationMembership.updateMany({
          where: { id: membership.id, state: 'revoked' },
          data: { state: membership.state, identityLinkId, updatedAt: now },
        });
        if (count === 0) throw invitationNotPending();
      }
      await appendAuditEvent(
        tx,
        'organisation_membership',
        membership.id,
        membershipOutcome.event,
        now,
      );
      if (cancelled !== null) {
        await this.removeRole(tx, organisation.id, existing.id, actor, now);
      }
      await tx.roleAssignment.create({
        data: {
          id: roleOutcome.assignment.id,
          scopeType: 'organisation',
          organisationId: organisation.id,
          userId: existing.id,
          role: roleOutcome.assignment.role,
          createdAt: now,
          updatedAt: now,
        },
      });
      await appendAuditEvent(
        tx,
        'role_assignment',
        roleOutcome.assignment.id,
        roleOutcome.event,
        now,
      );
      const notification = {
        recipientEmail: existing.email,
        accountableUserId,
        status: 'pending',
        updatedAt: now,
      };
      await tx.invitationNotification.upsert({
        where: {
          organisationId_userId: { organisationId: organisation.id, userId: existing.id },
        },
        create: {
          ...notification,
          id: randomUUID(),
          organisationId: organisation.id,
          userId: existing.id,
          membershipId: membership.id,
          attemptCount: 0,
          createdAt: now,
        },
        update: notification,
      });
    });
    const notificationStatus = await this.deliver(
      organisation.id,
      existing.id,
      organisation.name,
      roleOutcome.assignment.role,
      membershipOutcome.membership.id,
      actor,
    );
    return {
      userId: existing.id,
      email: existing.email,
      displayName: existing.displayName,
      accountState: existing.accountState as 'invited',
      organisationId: organisation.id,
      membershipId: membershipOutcome.membership.id,
      role: roleOutcome.assignment.role,
      createdAt: existing.createdAt.toISOString(),
      notificationStatus,
      responsibleDisplayName: accountableUserId === null ? null : principal.displayName,
      onHold: existing.accountState !== 'invited',
      awaitingRatification: accountableUserId === null,
    };
  }

  /**
   * Whether a revoked member had ever taken their invitation up. The record
   * says so exactly: one cancelled while on hold, or before they first signed
   * in anywhere, never was.
   */
  private async everBelonged(membershipId: string, accountState: string): Promise<boolean> {
    if (accountState === 'invited') return false;
    const last = await this.prisma.auditEvent.findFirst({
      where: { subjectType: 'organisation_membership', subjectId: membershipId },
      orderBy: { sequence: 'desc' },
      select: {
        metadata: true,
        occurredAt: true,
      },
    });
    const firstSignIn = await this.prisma.identityLink.findFirst({
      where: { user: { organisationMemberships: { some: { id: membershipId } } } },
      orderBy: { linkedAt: 'asc' },
      select: { linkedAt: true },
    });
    const change = last?.metadata as { from?: unknown; to?: unknown } | undefined;
    if (last === null || change?.to !== 'revoked') return true;
    return (
      change.from !== 'on_hold' && !(firstSignIn !== null && last.occurredAt < firstSignIn.linkedAt)
    );
  }

  /**
   * Every account in this organisation still `invited` (not yet activated
   * by a real, verified first sign-in) — the data source for the
   * organisation dashboard's Overview and Invitations tabs. Queries the
   * existing `OrganisationMembership`/`User`/`RoleAssignment`/
   * `InvitationNotification` tables directly; no new invitation aggregate,
   * since organisation invitations already provision membership and role
   * at send time (ADR-0025) and have nothing further to track beyond
   * delivery status.
   */
  async listPending(organisationId: string): Promise<OrganisationInvitationView[]> {
    await this.requireOrganisation(organisationId);
    const memberships = await this.prisma.organisationMembership.findMany({
      where: {
        organisationId,
        OR: [
          { state: 'on_hold' },
          { state: { not: 'revoked' }, user: { accountState: 'invited' } },
        ],
      },
      include: { user: true },
      orderBy: { createdAt: 'desc' },
    });
    if (memberships.length === 0) return [];

    const userIds = memberships.map((m) => m.userId);
    const [roleAssignments, notifications] = await Promise.all([
      this.prisma.roleAssignment.findMany({
        where: { organisationId, userId: { in: userIds } },
        select: { userId: true, role: true },
      }),
      this.prisma.invitationNotification.findMany({
        where: { organisationId, userId: { in: userIds } },
        select: {
          userId: true,
          status: true,
          accountableUser: { select: { displayName: true } },
        },
      }),
    ]);
    const roleByUser = new Map(roleAssignments.map((r) => [r.userId, r.role]));
    const notificationByUser = new Map(notifications.map((n) => [n.userId, n]));

    return memberships.map((membership) => ({
      userId: membership.userId,
      email: membership.user.email,
      displayName: membership.user.displayName,
      accountState: membership.user.accountState as OrganisationInvitationView['accountState'],
      organisationId,
      membershipId: membership.id,
      role: (roleByUser.get(membership.userId) ?? 'reader') as OrganisationInvitationView['role'],
      createdAt: membership.createdAt.toISOString(),
      notificationStatus:
        (notificationByUser.get(membership.userId)?.status as
          OrganisationInvitationView['notificationStatus'] | undefined) ?? 'pending',
      responsibleDisplayName:
        notificationByUser.get(membership.userId)?.accountableUser?.displayName ?? null,
      onHold: membership.state === 'on_hold' && membership.user.accountState !== 'invited',
      // `active` with nobody recorded was granted directly, not invited.
      awaitingRatification:
        membership.state !== 'active' &&
        !notificationByUser.get(membership.userId)?.accountableUser,
    }));
  }

  async resend(
    organisationId: string,
    userId: string,
    principal: Principal,
  ): Promise<{ readonly status: 'pending' | 'sent' | 'failed' }> {
    const organisation = await this.requireOrganisation(organisationId);
    const row = await this.prisma.invitationNotification.findUnique({
      where: { organisationId_userId: { organisationId, userId } },
      include: { user: true },
    });
    if (row === null) throw new NotFoundException('Invitation notification not found.');
    const membership = await this.prisma.organisationMembership.findUnique({
      where: { id: row.membershipId },
      select: { state: true },
    });
    if (membership?.state === 'revoked') throw invitationNotPending();
    const role = await this.prisma.roleAssignment.findFirst({
      where: { organisationId, userId, scopeType: 'organisation' },
      select: { role: true },
    });
    if (role === null) throw new NotFoundException('Invitation role not found.');
    const actor = await resolveActor(this.prisma, principal);
    const status = await this.deliver(
      organisationId,
      userId,
      organisation.name,
      role.role,
      row.membershipId,
      actor,
    );
    return { status };
  }

  /** An organisation administrator answers for this invitation from now on. */
  async takeOver(organisationId: string, userId: string, principal: Principal): Promise<void> {
    await this.requireOrganisation(organisationId);
    const actor = await resolveActor(this.prisma, principal);
    const now = new Date();

    await this.prisma.$transaction(async (tx) => {
      const administrator = await requireInstitutionalAdministrator(tx, organisationId, principal);
      // Offboarding cancels from the same locked row, so one of the two wins.
      await tx.$executeRaw`SELECT 1 FROM "invitation_notification"
        WHERE "organisation_id" = ${organisationId}::uuid AND "user_id" = ${userId}::uuid FOR UPDATE`;
      await tx.$executeRaw`SELECT 1 FROM "organisation_membership"
        WHERE "organisation_id" = ${organisationId}::uuid AND "user_id" = ${userId}::uuid FOR UPDATE`;
      const row = await tx.invitationNotification.findUnique({
        where: { organisationId_userId: { organisationId, userId } },
      });
      const membership = await tx.organisationMembership.findUnique({
        where: { organisationId_userId: { organisationId, userId } },
        include: { user: { select: { accountState: true, email: true } } },
      });
      if (
        membership === null ||
        // Granted directly: there is no invitation to answer for.
        (row === null && membership.state === 'active') ||
        !isPendingOrganisationInvitation(
          membership.state as MembershipState,
          membership.user.accountState !== 'invited',
        )
      ) {
        throw invitationNotPending();
      }

      if (row?.accountableUserId === administrator) return;

      // An invitation older than delivery tracking has no row to update.
      await tx.invitationNotification.upsert({
        where: { organisationId_userId: { organisationId, userId } },
        create: {
          id: randomUUID(),
          organisationId,
          userId,
          membershipId: membership.id,
          recipientEmail: membership.user.email ?? '',
          accountableUserId: administrator,
          status: 'pending',
          attemptCount: 0,
          createdAt: now,
          updatedAt: now,
        },
        update: { accountableUserId: administrator, updatedAt: now },
      });
      await appendAuditEvent(
        tx,
        'organisation_membership',
        membership.id,
        {
          action: 'organisation_membership.invitation_taken_over',
          actor,
          metadata: { from: row?.accountableUserId ?? 'not recorded', to: administrator },
        },
        now,
      );
    });
  }

  private async removeRole(
    tx: Prisma.TransactionClient,
    organisationId: string,
    userId: string,
    actor: Actor,
    at: Date,
  ): Promise<void> {
    const row = await tx.roleAssignment.findFirst({ where: { organisationId, userId } });
    if (row === null) return;
    const event = removeRoleAssignment(
      {
        id: toRoleAssignmentId(row.id),
        userId: toUserId(userId),
        role: row.role as WitnessRole,
        scope: { type: 'organisation', organisationId: toOrganisationId(organisationId) },
        viaInvitationId: null,
        createdAt: row.createdAt,
        updatedAt: row.updatedAt,
      },
      actor,
    );
    await tx.roleAssignment.delete({ where: { id: row.id } });
    await appendAuditEvent(tx, 'role_assignment', row.id, event, at);
  }

  private async deliver(
    organisationId: string,
    userId: string,
    organisationName: string,
    role: string,
    membershipId: string,
    actor: Actor,
  ): Promise<'pending' | 'sent' | 'failed'> {
    if (this.mailer === undefined || this.config === undefined) return 'pending';
    const now = new Date();
    const activationUrl = new URL('activate', this.config.webBaseUrl).toString();
    const current = await this.prisma.invitationNotification.findUnique({
      where: { organisationId_userId: { organisationId, userId } },
    });
    const attemptCount = (current?.attemptCount ?? 0) + 1;
    let result: { readonly messageId: string | null };
    try {
      // Both as they are now: it may have been cancelled, or the address taken off.
      const { state } = await this.prisma.organisationMembership.findUniqueOrThrow({
        where: { id: membershipId },
        select: { state: true },
      });
      if (state === 'revoked') throw new Error('The invitation has ended.');
      const to = await notificationAddress(this.prisma, userId);
      if (to === null) throw new Error('The account has no address.');
      result = await this.mailer.sendInvitation({
        to,
        organisationName,
        // Which may be another than the one they are written to at: only a
        // sign-in with this one takes the invitation up.
        invitedEmail: current?.recipientEmail || to,
        role,
        activationUrl,
      });
    } catch (error) {
      // Never the error's own message: a mail server's often quotes the address.
      const message = describeFailure(error);
      await this.prisma.invitationNotification.update({
        where: { organisationId_userId: { organisationId, userId } },
        data: { status: 'failed', attemptCount, lastError: message, updatedAt: now },
      });
      await this.appendNotificationAudit(
        userId,
        'user.invitation_notification_failed',
        actor,
        now,
        { organisationId, membershipId, attemptCount: String(attemptCount) },
      );
      return 'failed';
    }

    // SMTP acceptance is authoritative for delivery status. Persistence or
    // audit failures must surface to operators and must never rewrite a
    // successfully accepted message as `failed`.
    {
      await this.prisma.invitationNotification.update({
        where: { organisationId_userId: { organisationId, userId } },
        data: { status: 'sent', attemptCount, lastError: null, sentAt: now, updatedAt: now },
      });
      await this.appendNotificationAudit(userId, 'user.invitation_notification_sent', actor, now, {
        organisationId,
        membershipId,
        attemptCount: String(attemptCount),
        messageId: result.messageId ?? '',
      });
      return 'sent';
    }
  }

  private async appendNotificationAudit(
    userId: string,
    action: 'user.invitation_notification_sent' | 'user.invitation_notification_failed',
    actor: Actor,
    at: Date,
    metadata: Record<string, string>,
  ): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      await appendAuditEvent(tx, 'user', userId, { action, actor, metadata }, at);
    });
  }

  private async requireOrganisation(organisationId: string): Promise<{ id: string; name: string }> {
    const exists = await this.prisma.organisation.findUnique({
      where: { id: organisationId },
      select: { id: true, name: true },
    });

    if (exists === null) {
      throw new NotFoundException({
        error: {
          code: 'ORGANISATION_NOT_FOUND',
          message: `No organisation with id '${organisationId}'.`,
        },
      });
    }
    return exists;
  }
}
