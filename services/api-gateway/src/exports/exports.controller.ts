/** Downloads of an institution's own data. A person's own is `GET /me/export`. */

import { Controller, Get, Param, ParseUUIDPipe, Req, Res, UseGuards } from '@nestjs/common';
import type { Response } from 'express';

import {
  AuthorizationGuard,
  Requires,
  type RequestWithPrincipal,
} from '../authz/authorization.guard.js';
import { InstitutionalExportService } from './institutional-export.service.js';
import { startDownload } from './zip-download.js';

@Controller('api/v1')
@UseGuards(AuthorizationGuard)
export class ExportsController {
  constructor(private readonly exports: InstitutionalExportService) {}

  @Get('workspaces/:workspaceId/export')
  @Requires('workspace:export')
  async workspace(
    @Param('workspaceId', ParseUUIDPipe) workspaceId: string,
    @Req() request: RequestWithPrincipal,
    @Res() response: Response,
  ): Promise<void> {
    await this.exports.writeWorkspace(workspaceId, request.principal!, () =>
      startDownload(response, 'witness-workspace'),
    );
  }

  @Get('organisations/:organisationId/export')
  @Requires('organisation:export')
  async organisation(
    @Param('organisationId', ParseUUIDPipe) organisationId: string,
    @Req() request: RequestWithPrincipal,
    @Res() response: Response,
  ): Promise<void> {
    await this.exports.writeOrganisation(organisationId, request.principal!, () =>
      startDownload(response, 'witness-organisation'),
    );
  }
}
