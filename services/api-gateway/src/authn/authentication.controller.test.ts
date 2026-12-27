/**
 * `GET /api/v1/me` distinguishes several reasons a request is not served,
 * each with its own error code — that distinction is the point (see the
 * frontend's `apps/web/src/lib/auth.tsx`, which reacts differently to each
 * one rather than treating every non-2xx response as "sign in again").
 */

import { ForbiddenException, UnauthorizedException, BadRequestException } from '@nestjs/common';
import { describe, expect, it, vi } from 'vitest';

import type { SecurityJournalService } from '../security-journal/security-journal.service.js';
import type { WitnessConfig } from '@witness/config';

import { AuthenticationController, CurrentUserController } from './authentication.controller.js';
import type { AuthenticationService, CurrentUserResult } from './authentication.service.js';
import { DevelopmentIdentityProviderAdapter } from './development-identity-provider.adapter.js';
import type { IdentityProviderPort } from './identity-provider.port.js';
import type { SessionService, SessionLookupResult } from './session.service.js';

function fakeRequest(authorizationHeader: string | undefined, cookie?: string) {
  return { headers: { authorization: authorizationHeader, cookie } } as never;
}

function fakeAuthentication(getCurrentUserResult: CurrentUserResult) {
  return {
    getCurrentUser: vi.fn().mockResolvedValue(getCurrentUserResult),
  } as unknown as AuthenticationService;
}

function fakeSessions(result: SessionLookupResult) {
  return {
    resolveSession: vi.fn().mockResolvedValue(result),
  } as unknown as SessionService;
}

/** As in development, where there is no archive to wait for. */
const NO_JOURNAL = { position: async () => null } as unknown as SecurityJournalService;

describe('CurrentUserController — error mapping', () => {
  it('UNAUTHENTICATED when no Authorization header is present', async () => {
    const controller = new CurrentUserController(
      fakeAuthentication({ status: 'not_found' }),
      fakeSessions({ status: 'not_found' }),
      {} as never,
      {} as never,
      {} as never,
      {} as never,
    );

    await expect(controller.me(fakeRequest(undefined))).rejects.toMatchObject({
      response: { error: { code: 'UNAUTHENTICATED' } },
    });
    await expect(controller.me(fakeRequest(undefined))).rejects.toBeInstanceOf(
      UnauthorizedException,
    );
  });

  it('UNAUTHENTICATED for a token that was never issued', async () => {
    const controller = new CurrentUserController(
      fakeAuthentication({ status: 'not_found' }),
      fakeSessions({ status: 'not_found' }),
      {} as never,
      {} as never,
      {} as never,
      {} as never,
    );

    await expect(controller.me(fakeRequest('Bearer never-issued'))).rejects.toMatchObject({
      response: { error: { code: 'UNAUTHENTICATED' } },
    });
  });

  it('SESSION_EXPIRED for a token whose session has lapsed', async () => {
    const controller = new CurrentUserController(
      fakeAuthentication({ status: 'not_found' }),
      fakeSessions({ status: 'expired' }),
      {} as never,
      {} as never,
      {} as never,
      {} as never,
    );

    await expect(controller.me(fakeRequest('Bearer expired-token'))).rejects.toMatchObject({
      response: { error: { code: 'SESSION_EXPIRED' } },
    });
  });

  it('ACCOUNT_SUSPENDED for a valid session whose account is now suspended', async () => {
    const controller = new CurrentUserController(
      fakeAuthentication({ status: 'suspended' }),
      fakeSessions({ status: 'valid', userId: 'user-1' }),
      {} as never,
      {} as never,
      {} as never,
      {} as never,
    );

    const call = controller.me(fakeRequest('Bearer valid-token'));
    await expect(call).rejects.toBeInstanceOf(ForbiddenException);
    await expect(controller.me(fakeRequest('Bearer valid-token'))).rejects.toMatchObject({
      response: { error: { code: 'ACCOUNT_SUSPENDED' } },
    });
  });

  it('ACCOUNT_DEACTIVATED for a valid session whose account is now deactivated', async () => {
    const controller = new CurrentUserController(
      fakeAuthentication({ status: 'deactivated' }),
      fakeSessions({ status: 'valid', userId: 'user-1' }),
      {} as never,
      {} as never,
      {} as never,
      {} as never,
    );

    await expect(controller.me(fakeRequest('Bearer valid-token'))).rejects.toMatchObject({
      response: { error: { code: 'ACCOUNT_DEACTIVATED' } },
    });
  });

  it('UNKNOWN_ACCOUNT for a valid session whose account row is gone', async () => {
    const controller = new CurrentUserController(
      fakeAuthentication({ status: 'not_found' }),
      fakeSessions({ status: 'valid', userId: 'ghost' }),
      {} as never,
      {} as never,
      {} as never,
      {} as never,
    );

    await expect(controller.me(fakeRequest('Bearer valid-token'))).rejects.toMatchObject({
      response: { error: { code: 'UNKNOWN_ACCOUNT' } },
    });
  });

  it('returns the current-user view for a valid session and an active account', async () => {
    const view = {
      id: 'user-1',
      displayName: 'Real User',
      email: 'real@example.com',
      accountState: 'active' as const,
      organisations: [],
      workspaces: [],
    };
    const controller = new CurrentUserController(
      fakeAuthentication({ status: 'ok', view }),
      fakeSessions({ status: 'valid', userId: 'user-1' }),
      {} as never,
      {} as never,
      {} as never,
      {} as never,
    );

    await expect(controller.me(fakeRequest('Bearer valid-token'))).resolves.toEqual(view);
  });

  it('resolves the same current-user view from the browser session cookie', async () => {
    const view = {
      id: 'user-1',
      displayName: 'Real User',
      email: 'real@example.com',
      accountState: 'active' as const,
      organisations: [],
      workspaces: [],
    };
    const sessions = fakeSessions({ status: 'valid', userId: 'user-1' });
    const controller = new CurrentUserController(
      fakeAuthentication({ status: 'ok', view }),
      sessions,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
    );
    await expect(
      controller.me(fakeRequest(undefined, 'witness_session=shared-token')),
    ).resolves.toEqual(view);
    expect(sessions.resolveSession).toHaveBeenCalledWith('shared-token');
  });
});

describe('AuthenticationController — dev-idp/authorize redirect_uri validation', () => {
  function controllerWithConfiguredRedirect(configuredRedirectUri: string) {
    const config = {
      webOrigin: 'http://localhost:3000',
      oidcRedirectUri: configuredRedirectUri,
    } as WitnessConfig;
    const identityProvider = new DevelopmentIdentityProviderAdapter(
      'development',
      'http://localhost:3001',
      'witness-api',
    );
    return new AuthenticationController(
      {} as AuthenticationService,
      identityProvider as unknown as IdentityProviderPort,
      config,
      NO_JOURNAL,
    );
  }

  function fakeResponse() {
    return { redirect: vi.fn() } as never;
  }

  it('rejects a redirect_uri that does not match the configured callback URI', () => {
    const controller = controllerWithConfiguredRedirect(
      'http://localhost:3001/api/v1/auth/callback',
    );

    expect(() =>
      controller.devIdpAuthorize(
        'state-1',
        'nonce-1',
        'challenge-1',
        'http://evil.example/callback',
        undefined,
        undefined,
        undefined,
        fakeResponse(),
      ),
    ).toThrow(BadRequestException);
  });

  it('accepts a redirect_uri that matches the configured callback URI', () => {
    const configuredRedirectUri = 'http://localhost:3001/api/v1/auth/callback';
    const controller = controllerWithConfiguredRedirect(configuredRedirectUri);
    const response = fakeResponse();

    expect(() =>
      controller.devIdpAuthorize(
        'state-1',
        'nonce-1',
        'challenge-1',
        configuredRedirectUri,
        undefined,
        undefined,
        undefined,
        response,
      ),
    ).not.toThrow();
    expect(response.redirect).toHaveBeenCalled();
  });
});

describe('AuthenticationController — independent application callback', () => {
  it.each([
    ['is told that it is added once the archive has that', true, 'added'],
    ['is not told that before', false, 'not_final'],
  ])('somebody who added a sign-in %s', async (_, confirmed, result) => {
    const journal = {
      position: vi.fn().mockResolvedValueOnce(4n).mockResolvedValue(6n),
      confirm: vi.fn().mockResolvedValue(confirmed),
    };
    const returnPath = '/profile?signIn=added';
    const controller = new AuthenticationController(
      {
        handleCallback: async () => ({ token: null, returnPath }),
      } as unknown as AuthenticationService,
      {} as IdentityProviderPort,
      { webBaseUrl: 'https://app.buildwithwitness.com/', profile: 'hybrid' } as WitnessConfig,
      journal as unknown as SecurityJournalService,
    );
    const response = { redirect: vi.fn() } as never;
    await controller.callback('code', 'state', fakeRequest(undefined), response);
    expect(journal.confirm).toHaveBeenCalledWith(6n);
    expect(response.redirect).toHaveBeenCalledWith(
      302,
      `https://app.buildwithwitness.com/profile?signIn=${result}`,
    );
  });

  it('returns a successful OIDC callback to the configured root-host application', async () => {
    const authentication = {
      handleCallback: vi.fn().mockResolvedValue({
        token: 'session-token',
        expiresAt: new Date('2030-01-01T00:00:00Z'),
      }),
    } as unknown as AuthenticationService;
    const response = { redirect: vi.fn(), cookie: vi.fn() } as never;
    const controller = new AuthenticationController(
      authentication,
      {} as IdentityProviderPort,
      {
        webBaseUrl: 'https://app.buildwithwitness.com/',
        profile: 'hybrid',
      } as WitnessConfig,
      NO_JOURNAL,
    );

    await controller.callback('oidc-code', 'oidc-state', fakeRequest(undefined), response);

    expect(response.cookie).toHaveBeenCalledWith('witness_session', 'session-token', {
      httpOnly: true,
      secure: true,
      sameSite: 'lax',
      path: '/',
      expires: new Date('2030-01-01T00:00:00Z'),
    });
    expect(response.redirect).toHaveBeenCalledWith(
      302,
      'https://app.buildwithwitness.com/workspaces',
    );
    expect(JSON.stringify(response.redirect.mock.calls)).not.toContain('session-token');
  });

  it('revokes server authority and expires the host-only browser cookie on logout', async () => {
    const signOut = vi.fn().mockResolvedValue(undefined);
    const controller = new AuthenticationController(
      { signOut } as unknown as AuthenticationService,
      {} as IdentityProviderPort,
      { profile: 'hybrid' } as WitnessConfig,
      NO_JOURNAL,
    );
    const response = { clearCookie: vi.fn() } as never;

    await expect(
      controller.logout(fakeRequest(undefined, 'witness_session=shared-token'), response),
    ).resolves.toEqual({ ok: true });

    expect(signOut).toHaveBeenCalledWith('shared-token');
    expect(response.clearCookie).toHaveBeenCalledWith('witness_session', {
      httpOnly: true,
      secure: true,
      sameSite: 'lax',
      path: '/',
    });
  });
});
