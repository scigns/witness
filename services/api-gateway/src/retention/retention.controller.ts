/** `/api/v1/workspaces/:workspaceId/retention` — administrators only. */

import {
  BadRequestException,
  Body,
  Controller,
  Get,
  HttpCode,
  Param,
  ParseEnumPipe,
  ParseUUIDPipe,
  Post,
  Put,
  Req,
  UseGuards,
} from '@nestjs/common';

import {
  RETAINED_TYPES,
  confirmErasureRequestSchema,
  setRetentionHoldRequestSchema,
  setRetentionPeriodRequestSchema,
  type ErasurePreviewView,
  type RetainedType,
  type RetentionView,
} from '@witness/contracts';

import {
  AuthorizationGuard,
  Requires,
  type RequestWithPrincipal,
} from '../authz/authorization.guard.js';
import { ErasureService } from './erasure.service.js';
import { RetentionService } from './retention.service.js';

export const RETAINED_TYPE_PARAM = Object.fromEntries(RETAINED_TYPES.map((type) => [type, type]));

@Controller('api/v1/workspaces/:workspaceId/retention')
@UseGuards(AuthorizationGuard)
export class RetentionController {
  constructor(
    private readonly retention: RetentionService,
    private readonly erasure: ErasureService,
  ) {}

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
    @Param('type', new ParseEnumPipe(RETAINED_TYPE_PARAM)) type: RetainedType,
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

  /** What would go, for the person about to confirm it. Refused if it may not. */
  @Get(':type/:itemId/erasure')
  @Requires('workspace:erase')
  async previewErasure(
    @Param('workspaceId', ParseUUIDPipe) workspaceId: string,
    @Param('type', new ParseEnumPipe(RETAINED_TYPE_PARAM)) type: RetainedType,
    @Param('itemId', ParseUUIDPipe) itemId: string,
    @Req() request: RequestWithPrincipal,
  ): Promise<ErasurePreviewView> {
    return this.erasure.preview(workspaceId, type, itemId, request.principal!);
  }

  /** Confirms the plan that was previewed, and no other. It cannot be undone. */
  @Post(':type/:itemId/erasure')
  @HttpCode(200)
  @Requires('workspace:erase')
  async erase(
    @Param('workspaceId', ParseUUIDPipe) workspaceId: string,
    @Param('type', new ParseEnumPipe(RETAINED_TYPE_PARAM)) type: RetainedType,
    @Param('itemId', ParseUUIDPipe) itemId: string,
    @Body() body: unknown,
    @Req() request: RequestWithPrincipal,
  ): Promise<RetentionView> {
    const parsed = confirmErasureRequestSchema.safeParse(body);
    if (!parsed.success) throw invalid('Look at what will be deleted before you confirm it.');
    await this.erasure.erase(workspaceId, type, itemId, parsed.data.plan, request.principal!);
    return this.retention.view(workspaceId);
  }
}

function invalid(message: string): BadRequestException {
  return new BadRequestException({ error: { code: 'VALIDATION_FAILED', message } });
}
