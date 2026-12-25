/**
 * HTTP adapter for organisation-scoped user onboarding, nested under an
 * organisation — same pattern as `OrganisationMembershipsController`: parse,
 * authorise, delegate, serialise (ADR-0003).
 */

import {
  BadRequestException,
  Body,
  Controller,
  Get,
  HttpCode,
  Param,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';

import {
  inviteOrganisationUserRequestSchema,
  type OrganisationInvitationView,
} from '@witness/contracts';
import { DomainError } from '@witness/domain';

import {
  AuthorizationGuard,
  Requires,
  type RequestWithPrincipal,
} from '../authz/authorization.guard.js';
import { OrganisationInvitationsService } from './organisation-invitations.service.js';

@Controller('api/v1/organisations/:organisationId/users')
@UseGuards(AuthorizationGuard)
export class OrganisationInvitationsController {
  constructor(private readonly invitations: OrganisationInvitationsService) {}

  @Post()
  @Requires('user:create')
  async invite(
    @Param('organisationId') organisationId: string,
    @Body() body: unknown,
    @Req() request: RequestWithPrincipal,
  ): Promise<OrganisationInvitationView> {
    const parsed = inviteOrganisationUserRequestSchema.safeParse(body);

    if (!parsed.success) {
      throw new BadRequestException({
        error: {
          code: 'VALIDATION_FAILED',
          message: 'The request body is not valid.',
          fields: parsed.error.flatten().fieldErrors,
        },
      });
    }

    try {
      return await this.invitations.invite(organisationId, parsed.data, request.principal!);
    } catch (error) {
      if (error instanceof DomainError) {
        throw new BadRequestException({
          error: { code: error.code, message: error.message },
        });
      }
      throw error;
    }
  }

  /** Every account in this organisation still in `invited` state — the org Overview/Invitations tabs' data source. */
  @Get('pending')
  @Requires('organisation_membership:read')
  async listPending(
    @Param('organisationId') organisationId: string,
  ): Promise<OrganisationInvitationView[]> {
    return this.invitations.listPending(organisationId);
  }

  @Post(':userId/invitation/take-over')
  @HttpCode(204)
  @Requires('user:create')
  async takeOver(
    @Param('organisationId') organisationId: string,
    @Param('userId') userId: string,
    @Req() request: RequestWithPrincipal,
  ): Promise<void> {
    await this.invitations.takeOver(organisationId, userId, request.principal!);
  }

  @Post(':userId/invitation/resend')
  @Requires('user:create')
  async resend(
    @Param('organisationId') organisationId: string,
    @Param('userId') userId: string,
    @Req() request: RequestWithPrincipal,
  ): Promise<{ readonly status: 'pending' | 'sent' | 'failed' }> {
    return this.invitations.resend(organisationId, userId, request.principal!);
  }
}
