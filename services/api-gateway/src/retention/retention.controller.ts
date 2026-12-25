/** `/api/v1/workspaces/:workspaceId/retention` — administrators only. */

import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Param,
  ParseEnumPipe,
  ParseUUIDPipe,
  Put,
  Req,
  UseGuards,
} from '@nestjs/common';

import {
  RETAINED_TYPES,
  setRetentionHoldRequestSchema,
  setRetentionPeriodRequestSchema,
  type RetainedType,
  type RetentionView,
} from '@witness/contracts';

import {
  AuthorizationGuard,
  Requires,
  type RequestWithPrincipal,
} from '../authz/authorization.guard.js';
import { RetentionService } from './retention.service.js';

const TYPES = Object.fromEntries(RETAINED_TYPES.map((type) => [type, type]));

@Controller('api/v1/workspaces/:workspaceId/retention')
@UseGuards(AuthorizationGuard)
export class RetentionController {
  constructor(private readonly retention: RetentionService) {}

  @Get()
  @Requires('workspace:manage_retention')
  async get(@Param('workspaceId', ParseUUIDPipe) workspaceId: string): Promise<RetentionView> {
    return this.retention.view(workspaceId);
  }

  @Put()
  @Requires('workspace:manage_retention')
  async setPeriod(
    @Param('workspaceId', ParseUUIDPipe) workspaceId: string,
    @Body() body: unknown,
    @Req() request: RequestWithPrincipal,
  ): Promise<RetentionView> {
    const parsed = setRetentionPeriodRequestSchema.safeParse(body);
    if (!parsed.success) {
      throw invalid('Give a whole number of months from 1 to 1200, or none.');
    }
    return this.retention.setPeriod(workspaceId, parsed.data.months, request.principal!);
  }

  @Put(':type/:itemId/hold')
  @Requires('workspace:manage_retention')
  async setHold(
    @Param('workspaceId', ParseUUIDPipe) workspaceId: string,
    @Param('type', new ParseEnumPipe(TYPES)) type: RetainedType,
    @Param('itemId', ParseUUIDPipe) itemId: string,
    @Body() body: unknown,
    @Req() request: RequestWithPrincipal,
  ): Promise<RetentionView> {
    const parsed = setRetentionHoldRequestSchema.safeParse(body);
    if (!parsed.success) throw invalid('Give a reason of 500 characters or fewer.');
    return this.retention.setHold(
      workspaceId,
      type,
      itemId,
      parsed.data.reason,
      request.principal!,
    );
  }
}

function invalid(message: string): BadRequestException {
  return new BadRequestException({ error: { code: 'VALIDATION_FAILED', message } });
}
