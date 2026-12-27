import { applicationReturnUrl } from './application-return-path.js';
/**
 * HTTP adapter for sign-in, sign-out, and the current-user endpoint.
 *
 * Deliberately NOT behind `AuthorizationGuard`/`@Requires(...)`: these routes
 * are either what *produces* a principal (`login`, `callback`) or are
 * self-service with no resource-scoped action to check (`logout`, `me`) —
 * the same reasoning `HealthController` already applies to `/health` and
 * `/ready`. `me` still refuses an absent or invalid session; it just does so
 * directly rather than through the action-grants table, because "may see my
 * own identity" is not a role-gated action.
 *
 * Return paths are validated application-relative paths bound to one-time
 * server login state. Redirects remain beneath the configured web base;
 * caller-supplied external URLs are rejected.
 */

import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  ForbiddenException,
  Get,
  HttpCode,
  Inject,
  Param,
  ParseEnumPipe,
  ParseUUIDPipe,
  Patch,
  Post,
  Put,
  Query,
  Req,
  Res,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import type { Request, Response } from 'express';

import {
  addSignInRequestSchema,
  confirmErasureRequestSchema,
  confirmPersonalSignInRequestSchema,
  setNotificationAddressRequestSchema,
  setRetentionPeriodRequestSchema,
  updateOwnProfileRequestSchema,
  type AddSignInView,
  type CurrentUserView,
  type ErasurePreviewView,
  type RetainedType,
  type RetentionView,
  type SignInsView,
} from '@witness/contracts';
import type { WitnessConfig } from '@witness/config';

import type { Principal } from '../authz/authorization.port.js';
import { notPersonal, sessionEnded } from '../infrastructure/sign-in-reach.helper.js';
import { IdentityProviderGate } from '../identity-provider/identity-provider-gate.js';
import { ChangeNotConfirmedError } from '../security-journal/confirmed-changes.interceptor.js';
import { SecurityJournalService } from '../security-journal/security-journal.service.js';
import { WITNESS_CONFIG } from '../tokens.js';
import {
  AuthenticationDeniedError,
  AuthenticationService,
  type CurrentUserResult,
} from './authentication.service.js';
import { DevelopmentIdentityProviderAdapter } from './development-identity-provider.adapter.js';
import { IdentityProviderPort } from './identity-provider.port.js';
import { PersonalExportService } from '../personal-workspaces/personal-export.service.js';
import { PersonalWorkspacesService } from '../personal-workspaces/personal-workspaces.service.js';
import { startDownload } from '../exports/zip-download.js';
import { ErasureService } from '../retention/erasure.service.js';
import { RETAINED_TYPE_PARAM } from '../retention/retention.controller.js';
import { RetentionService } from '../retention/retention.service.js';
import { SessionService } from './session.service.js';
import { SignInsService } from './sign-ins.service.js';
import { BROWSER_SESSION_COOKIE, cookieToken, sessionToken } from './browser-session.js';

@Controller('api/v1/auth')
export class AuthenticationController {
  constructor(
    private readonly authentication: AuthenticationService,
    private readonly identityProvider: IdentityProviderPort,
    @Inject(WITNESS_CONFIG) private readonly config: WitnessConfig,
    private readonly journal: SecurityJournalService,
  ) {}

  @Get('login')
  async login(
    @Query('prompt') prompt: string | undefined,
    @Query('returnTo') returnTo: string | undefined,
    @Res() response: Response,
  ): Promise<void> {
    if (prompt !== undefined && prompt !== 'create' && prompt !== 'login') {
      throw new BadRequestException({
        error: { code: 'INVALID_PROMPT', message: 'Unsupported sign-in prompt.' },
      });
    }
    await this.sendTo(response, this.authentication.startLogin(prompt, returnTo));
  }

  @Get('register')
  async register(@Res() response: Response): Promise<void> {
    await this.sendTo(response, this.authentication.startLogin('create'));
  }

  @Get('forgot-password')
  async forgotPassword(@Res() response: Response): Promise<void> {
    await this.sendTo(response, this.authentication.startPasswordRecovery());
  }

  /** To the provider, or to the page that says why not. */
  private async sendTo(
    response: Response,
    start: Promise<{ readonly redirectUrl: string }>,
  ): Promise<void> {
    try {
      response.redirect(302, (await start).redirectUrl);
    } catch (error) {
      if (!(error instanceof AuthenticationDeniedError)) throw error;
      response.redirect(302, this.errorPage(error.reason));
    }
  }

  private errorPage(reason: string): string {
    const target = new URL('auth/error', this.config.webBaseUrl);
    target.searchParams.set('reason', reason);
    return target.toString();
  }

  @Get('callback')
  async callback(
    @Query('code') code: string | undefined,
    @Query('state') state: string | undefined,
    @Req() request: Request,
    @Res() response: Response,
  ): Promise<void> {
    try {
      const before = await this.journal.position();
      const session = await this.authentication.handleCallback(
        code ?? '',
        state ?? '',
        cookieToken(request),
      );
      // Adding a sign-in decides what the others reach. It answers with a
      // redirect, so `ConfirmedChangesInterceptor` would come too late.
      if (session.token === null) await this.requireConfirmed(before);
      if (session.token !== null) {
        response.cookie(BROWSER_SESSION_COOKIE, session.token, {
          httpOnly: true,
          secure: this.config.profile !== 'development',
          sameSite: 'lax',
          path: '/',
          expires: session.expiresAt,
        });
      }
      // The opaque Witness session never enters a URL or frontend JavaScript.
      response.redirect(302, applicationReturnUrl(this.config.webBaseUrl, session.returnPath));
    } catch (error) {
      if (error instanceof ChangeNotConfirmedError) {
        const profile = '/profile?signIn=not_final';
        response.redirect(302, applicationReturnUrl(this.config.webBaseUrl, profile));
        return;
      }
      const reason = error instanceof AuthenticationDeniedError ? error.reason : 'invalid_callback';
      response.redirect(302, this.errorPage(reason));
    }
  }

  private async requireConfirmed(before: bigint | null): Promise<void> {
    if (before === null) return;
    const now = await this.journal.position();
    if (now !== null && now > before && !(await this.journal.confirm(now))) {
      throw new ChangeNotConfirmedError();
    }
  }

  @Post('logout')
  async logout(
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<{ ok: true }> {
    const token = sessionToken(request);
    if (token !== null) {
      await this.authentication.signOut(token);
    }
    response.clearCookie(BROWSER_SESSION_COOKIE, {
      httpOnly: true,
      secure: this.config.profile !== 'development',
      sameSite: 'lax',
      path: '/',
    });
    // Idempotent by design: signing out with no session, or a session that
    // was already invalid, is not an error — the caller's intent (be signed
    // out) is already satisfied.
    return { ok: true };
  }

  /**
   * The development-only simulated identity provider's authorization
   * endpoint. Only reachable when the development profile is active — the
   * only profile in which `IdentityProviderPort` is ever bound to
   * `DevelopmentIdentityProviderAdapter` (see `app.module.ts`).
   */
  @Get('dev-idp/authorize')
  devIdpAuthorize(
    @Query('state') state: string | undefined,
    @Query('nonce') nonce: string | undefined,
    @Query('code_challenge') codeChallenge: string | undefined,
    @Query('redirect_uri') redirectUri: string | undefined,
    @Query('subject') subject: string | undefined,
    @Query('email') email: string | undefined,
    @Query('name') name: string | undefined,
    @Res() response: Response,
  ): void {
    if (!(this.identityProvider instanceof DevelopmentIdentityProviderAdapter)) {
      throw new BadRequestException({
        error: {
          code: 'DEV_IDP_NOT_ACTIVE',
          message: 'The development identity provider is not active in this profile.',
        },
      });
    }

    if (
      state === undefined ||
      nonce === undefined ||
      codeChallenge === undefined ||
      redirectUri === undefined
    ) {
      throw new BadRequestException({
        error: { code: 'MALFORMED_REQUEST', message: 'Missing required authorization parameters.' },
      });
    }

    // This file's own header promises every redirect target is the fixed
    // web origin or a fixed path under it — never caller-supplied. Without
    // this check, `redirect_uri` here would be the one exception: a crafted
    // link could send a developer following it to an arbitrary origin. The
    // route is development-profile-only, so the blast radius is a local
    // dev machine, but the promise should hold without a footnote.
    if (redirectUri !== this.config.oidcRedirectUri) {
      throw new BadRequestException({
        error: {
          code: 'MALFORMED_REQUEST',
          message: 'redirect_uri does not match the configured callback URI.',
        },
      });
    }

    // No real consent screen: a query-param-selectable test identity, with a
    // clearly-fake default. This is the one place this file trusts caller
    // input outright — acceptable only because the whole class this belongs
    // to refuses to construct outside the development profile.
    const code = this.identityProvider.registerAuthorizationAttempt({
      nonce,
      codeChallenge,
      redirectUri,
      subject: subject ?? 'dev-subject-1',
      email: email ?? 'dev@example.com',
      name: name ?? 'Development User',
    });

    const target = new URL(redirectUri);
    target.searchParams.set('code', code);
    target.searchParams.set('state', state);
    response.redirect(302, target.toString());
  }
}

/**
 * Separate from `AuthenticationController` only because NestJS route
 * prefixes cannot express `/api/v1/me` as a sibling of `/api/v1/auth/*`
 * from within the same `@Controller('api/v1/auth')`. Same no-guard
 * reasoning as above: "may see my own identity" is not a role-gated action.
 */
@Controller('api/v1/me')
export class CurrentUserController {
  constructor(
    private readonly authentication: AuthenticationService,
    private readonly sessions: SessionService,
    private readonly personalWorkspaces: PersonalWorkspacesService,
    private readonly personalExport: PersonalExportService,
    private readonly retention: RetentionService,
    private readonly erasure: ErasureService,
  ) {}

  @Get()
  async me(@Req() request: Request): Promise<CurrentUserView> {
    return (await this.requireAccount(request)).view;
  }

  /**
   * A person editing their own profile. Same no-guard reasoning as `me` —
   * "may describe yourself" is not a role-gated action — and deliberately
   * narrow: `updateOwnProfileRequestSchema` only accepts `bio`, so there is
   * no path here to change `displayName` or `email`.
   */
  @Patch()
  async updateProfile(@Req() request: Request, @Body() body: unknown): Promise<CurrentUserView> {
    const { userId, sessionId } = await requireSession(this.sessions, request);
    const parsed = updateOwnProfileRequestSchema.safeParse(body);

    if (!parsed.success) {
      throw new BadRequestException({
        error: {
          code: 'VALIDATION_FAILED',
          message: 'The request body is not valid.',
          fields: parsed.error.flatten().fieldErrors,
        },
      });
    }

    return toCurrentUserView(
      await this.authentication.updateProfile(userId, sessionId, parsed.data),
    );
  }

  /** Create the signed-in person's own workspace, once. It has no input: it can only ever be theirs. */
  @Post('personal-workspace')
  @HttpCode(200)
  async createPersonalWorkspace(@Req() request: Request): Promise<CurrentUserView> {
    await this.personalWorkspaces.ensure((await this.requireOwner(request)).owner);
    return (await this.requireAccount(request)).view;
  }

  /** The signed-in person's copy of their own data. It has no input: it can only ever be theirs. */
  @Get('export')
  async exportPersonalData(@Req() request: Request, @Res() response: Response): Promise<void> {
    const { owner } = await this.requireOwner(request);
    await this.personalExport.write(owner, () => startDownload(response, 'witness-my-data'));
  }

  /** What is past the period the owner set for themselves. */
  @Get('personal-workspace/retention')
  async personalRetention(@Req() request: Request): Promise<RetentionView> {
    return this.retention.view({ ownerId: (await this.requireOwner(request)).owner.id });
  }

  @Put('personal-workspace/retention')
  async setPersonalRetention(
    @Req() request: Request,
    @Body() body: unknown,
  ): Promise<RetentionView> {
    const { owner, principal } = await this.requireOwner(request);
    const parsed = setRetentionPeriodRequestSchema.safeParse(body);
    if (!parsed.success) {
      throw new BadRequestException({
        error: {
          code: 'VALIDATION_FAILED',
          message: 'Give a whole number of months from 1 to 1200, or none.',
        },
      });
    }
    return this.retention.setPeriod({ ownerId: owner.id }, parsed.data.months, principal);
  }

  /** What would go, for the owner about to confirm it. Refused if it may not. */
  @Get('personal-workspace/items/:type/:itemId/erasure')
  async previewPersonalErasure(
    @Req() request: Request,
    @Param('type', new ParseEnumPipe(RETAINED_TYPE_PARAM)) type: RetainedType,
    @Param('itemId', ParseUUIDPipe) itemId: string,
  ): Promise<ErasurePreviewView> {
    const { owner, principal } = await this.requireOwner(request);
    return this.erasure.preview({ ownerId: owner.id }, type, itemId, principal);
  }

  /** The owner's confirmation of what they were shown. It cannot be undone, and needs no period to have ended. */
  @Post('personal-workspace/items/:type/:itemId/erasure')
  @HttpCode(200)
  async erasePersonal(
    @Req() request: Request,
    @Param('type', new ParseEnumPipe(RETAINED_TYPE_PARAM)) type: RetainedType,
    @Param('itemId', ParseUUIDPipe) itemId: string,
    @Body() body: unknown,
  ): Promise<RetentionView> {
    const { owner, principal } = await this.requireOwner(request);
    const parsed = confirmErasureRequestSchema.safeParse(body);
    if (!parsed.success) {
      throw new BadRequestException({
        error: {
          code: 'VALIDATION_FAILED',
          message: 'Look at what will be deleted before you confirm it.',
        },
      });
    }
    const place = { ownerId: owner.id };
    await this.erasure.erase(place, type, itemId, parsed.data.plan, principal);
    return this.retention.view({ ownerId: owner.id });
  }

  /**
   * The owner, for what is private to them: refused if the account is
   * suspended or closed, and unless a personal sign-in is asking (ADR-0036).
   */
  private async requireOwner(
    request: Request,
  ): Promise<{ owner: CurrentUserView; principal: Principal }> {
    const { view, sessionId } = await this.requireAccount(request);
    if (view.personalAccess !== 'open') {
      throw notPersonal({
        limited: view.personalAccess === 'use_personal_sign_in',
        lost: view.personalAccess === 'personal_sign_in_lost',
        lapsed: view.personalAccess === 'verify_personal_address',
      });
    }
    const { id, displayName } = view;
    return {
      owner: view,
      principal: { subject: `user:${id}`, displayName, kind: 'human', roles: [], sessionId },
    };
  }

  private async requireAccount(
    request: Request,
  ): Promise<{ view: CurrentUserView; sessionId: string }> {
    const { userId, sessionId } = await requireSession(this.sessions, request);
    const view = toCurrentUserView(await this.authentication.getCurrentUser(userId, sessionId));
    return { view, sessionId };
  }
}

/** The sign-ins on the signed-in person's own account. No route names anybody else's. */
@Controller('api/v1/me/sign-ins')
export class SignInsController {
  constructor(
    private readonly authentication: AuthenticationService,
    private readonly sessions: SessionService,
    private readonly signIns: SignInsService,
    private readonly identityProvider: IdentityProviderGate,
  ) {}

  @Get()
  async list(@Req() request: Request): Promise<SignInsView> {
    const { userId, token } = await this.requireAccount(request);
    return this.signIns.list(userId, token);
  }

  /** Where to go to prove the other sign-in. Nothing is added until that is done. */
  @Post()
  @HttpCode(200)
  async add(@Req() request: Request, @Body() body: unknown): Promise<AddSignInView> {
    const { userId, token } = await this.requireAccount(request);
    const parsed = addSignInRequestSchema.safeParse(body);
    if (!parsed.success) {
      throw new BadRequestException({
        error: {
          code: 'VALIDATION_FAILED',
          message: 'Say which sign-in you will keep, whoever you work for.',
        },
      });
    }
    const { sessionId } = await this.signIns.assertMayChange(userId, token);
    if (!(await this.identityProvider.isOpen())) {
      throw new ServiceUnavailableException({
        error: {
          code: 'SIGN_IN_CLOSED',
          message:
            'A sign-in cannot be added at the moment, because the sign-in service is being ' +
            'checked or recovered. Nothing was changed. Try again later.',
        },
      });
    }
    return this.authentication.startLogin('login', undefined, {
      linkingSessionId: sessionId,
      linkingPersonal: parsed.data.personal === 'new',
    });
  }

  /** The owner's word that the sign-in in use is theirs alone, whoever employs them. */
  @Put('personal')
  async confirmPersonal(@Req() request: Request, @Body() body: unknown): Promise<SignInsView> {
    const { userId, token } = await this.requireAccount(request);
    if (!confirmPersonalSignInRequestSchema.safeParse(body).success) {
      throw new BadRequestException({
        error: {
          code: 'VALIDATION_FAILED',
          message: 'Confirm that you alone control this sign-in, whoever you work for.',
        },
      });
    }
    return this.signIns.confirmPersonal(userId, token);
  }

  /** Where Witness writes to: only ever an address already on the account. */
  @Put('notified')
  async setNotified(@Req() request: Request, @Body() body: unknown): Promise<SignInsView> {
    const { userId, token } = await this.requireAccount(request);
    const parsed = setNotificationAddressRequestSchema.safeParse(body);
    if (!parsed.success) {
      throw new BadRequestException({
        error: { code: 'VALIDATION_FAILED', message: 'Choose one of your sign-ins.' },
      });
    }
    return this.signIns.setNotified(userId, token, parsed.data.signInId);
  }

  @Delete(':signInId')
  async remove(
    @Req() request: Request,
    @Param('signInId', ParseUUIDPipe) signInId: string,
  ): Promise<SignInsView> {
    const { userId, token } = await this.requireAccount(request);
    return this.signIns.remove(userId, token, signInId);
  }

  private async requireAccount(request: Request): Promise<{ userId: string; token: string }> {
    const session = await requireSession(this.sessions, request);
    toCurrentUserView(await this.authentication.getCurrentUser(session.userId, session.sessionId));
    return session;
  }
}

async function requireSession(
  sessions: SessionService,
  request: Request,
): Promise<{ userId: string; sessionId: string; token: string }> {
  const token = sessionToken(request);
  if (token === null) {
    throw new UnauthorizedException({
      error: { code: 'UNAUTHENTICATED', message: 'No valid session. Sign in first.' },
    });
  }

  const session = await sessions.resolveSession(token);
  if (session.status === 'not_found') {
    throw new UnauthorizedException({
      error: { code: 'UNAUTHENTICATED', message: 'No valid session. Sign in first.' },
    });
  }
  if (session.status === 'expired') {
    throw new UnauthorizedException({
      error: { code: 'SESSION_EXPIRED', message: 'Your session has expired. Sign in again.' },
    });
  }

  return { userId: session.userId, sessionId: session.sessionId, token };
}

function toCurrentUserView(currentUser: CurrentUserResult): CurrentUserView {
  switch (currentUser.status) {
    case 'ok':
      return currentUser.view;
    case 'signed_out':
      throw sessionEnded();
    case 'not_found':
      // The session token was valid, but its account no longer is —
      // defensive only: `AuthSession.user` has `onDelete: Restrict`, so a
      // User row referenced by a live session cannot normally be deleted.
      throw new UnauthorizedException({
        error: {
          code: 'UNKNOWN_ACCOUNT',
          message: 'This session no longer maps to a valid account.',
        },
      });
    case 'suspended':
      throw new ForbiddenException({
        error: {
          code: 'ACCOUNT_SUSPENDED',
          message: 'This account has been suspended. Contact an administrator.',
        },
      });
    case 'deactivated':
      throw new ForbiddenException({
        error: {
          code: 'ACCOUNT_DEACTIVATED',
          message: 'This account has been deactivated. Contact an administrator.',
        },
      });
  }
}
