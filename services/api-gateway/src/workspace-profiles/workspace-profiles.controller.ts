/**
 * `/api/v1/workspaces/:workspaceId/profile` — always the caller's own.
 *
 * There is no user id in the route, so nobody, an administrator included, can
 * write someone else's description of themselves. The guard decides whether
 * the caller still has access to this workspace.
 */

import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Param,
  ParseUUIDPipe,
  Patch,
  Req,
  UseGuards,
} from '@nestjs/common';

import { updateWorkspaceProfileRequestSchema, type WorkspaceProfileView } from '@witness/contracts';

import {
  AuthorizationGuard,
  Requires,
  type RequestWithPrincipal,
} from '../authz/authorization.guard.js';
import { WorkspaceProfilesService } from './workspace-profiles.service.js';

@Controller('api/v1/workspaces/:workspaceId/profile')
@UseGuards(AuthorizationGuard)
export class WorkspaceProfilesController {
  constructor(private readonly profiles: WorkspaceProfilesService) {}

  @Get()
  @Requires('workspace:read')
  async get(
    @Param('workspaceId', ParseUUIDPipe) workspaceId: string,
    @Req() request: RequestWithPrincipal,
  ): Promise<WorkspaceProfileView> {
    return this.profiles.getOwn(workspaceId, request.principal!);
  }

  @Patch()
  @Requires('workspace:read')
  async update(
    @Param('workspaceId', ParseUUIDPipe) workspaceId: string,
    @Body() body: unknown,
    @Req() request: RequestWithPrincipal,
  ): Promise<WorkspaceProfileView> {
    const parsed = updateWorkspaceProfileRequestSchema.safeParse(body);
    if (!parsed.success) {
      throw new BadRequestException({
        error: {
          code: 'VALIDATION_FAILED',
          message: 'The profile is not valid.',
          fields: parsed.error.flatten().fieldErrors,
        },
      });
    }
    return this.profiles.updateOwn(workspaceId, parsed.data, request.principal!);
  }
}
