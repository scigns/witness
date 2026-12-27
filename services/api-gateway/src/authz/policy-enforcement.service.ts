/**
 * The single per-request authorisation decision point (BUILD_ROADMAP.md
 * Milestone 1.4, Authorisation hardening) — what `AuthorizationGuard` calls
 * instead of `AuthorizationPort.decide()` directly.
 *
 * Deny-by-default, structurally: every path below that is not an explicit
 * `{ allowed: true }` is a denial, and a thrown error from either the
 * database or the Casbin policy engine is caught and treated as a denial
 * (ADR-0007's accepted "fail-closed availability cost" — a policy-decision
 * bug becomes an outage, never a silent allow).
 *
 * The unverified `X-Witness-Dev-User` header path is untouched: a principal
 * whose `subject` does not start with `user:` (i.e. not a real,
 * Milestone-1.3 session) is not a user this service can look up
 * organisation or workspace membership for, so it falls back to
 * `AuthorizationPort.decide()` — the same flat, unscoped role-grants check
 * that has always governed that path. Scoping is a property of real
 * identity; it cannot apply to a header nobody has verified.
 */

import { Injectable, Logger } from '@nestjs/common';
import type { Prisma } from '@prisma/client';

// `AuthorizationPort` is imported as a *value*, not a type. It is the Nest
// injection token for this service's first constructor parameter, and an
// `import type` is erased at compile time — TypeScript then emits `Function`
// for `design:paramtypes` and Nest cannot resolve the dependency, so the
// application fails to boot. The unit tests do not catch this because they
// construct the service directly rather than through the container.
import { AuthorizationPort } from './authorization.port.js';
import type { Action, AuthorizationDecision, Principal } from './authorization.port.js';
import type { PrismaService } from '../infrastructure/prisma.service.js';
import { PolicyEngineService } from './policy-engine.service.js';
import { RoleResolutionService, type ResourceScope } from './role-resolution.service.js';
import { describeFailure } from '../observability/safe-error.js';

const SESSION_SUBJECT_PREFIX = 'user:';
const PLATFORM_ONLY_ACTIONS: ReadonlySet<Action> = new Set([
  'payment:settle',
  'platform_role:read',
  'platform_role:write',
  'platform_role:delete',
  'operator:read',
  'commercial_override:manage',
]);
// Operators must be able to inspect/render the invoices they originate without
// becoming members of the customer organisation. Customer billing roles remain
// scoped; platform authority adds only these financial read capabilities.
const PLATFORM_BILLING_READ_ACTIONS: ReadonlySet<Action> = new Set([
  'invoice:read',
  'invoice:render',
]);

function scopeLabel(scope: ResourceScope): string {
  switch (scope.type) {
    case 'global':
      return 'the global scope';
    case 'organisation':
      return `organisation '${scope.organisationId}'`;
    case 'workspace':
      return `workspace '${scope.workspaceId}'`;
  }
}

@Injectable()
export class PolicyEnforcementService {
  private readonly logger = new Logger(PolicyEnforcementService.name);

  constructor(
    private readonly legacyAuthorization: AuthorizationPort,
    private readonly roleResolution: RoleResolutionService,
    private readonly policyEngine: PolicyEngineService,
  ) {}

  /** The same decision, read inside a transaction that is about to act on it. */
  within(tx: Prisma.TransactionClient): PolicyEnforcementService {
    return new PolicyEnforcementService(
      this.legacyAuthorization,
      new RoleResolutionService(tx as PrismaService),
      this.policyEngine,
    );
  }

  async decide(
    principal: Principal,
    action: Action,
    scope: ResourceScope,
  ): Promise<AuthorizationDecision> {
    if (!principal.subject.startsWith(SESSION_SUBJECT_PREFIX)) {
      return this.legacyAuthorization.decide(principal, action);
    }

    const userId = principal.subject.slice(SESSION_SUBJECT_PREFIX.length);

    let tiers: string[];
    try {
      const reach = await this.roleResolution.reachOf(userId, principal.sessionId);
      if (reach === null) {
        return { allowed: false, reason: 'the session behind this principal is not live' };
      }
      tiers = PLATFORM_ONLY_ACTIONS.has(action)
        ? await this.roleResolution.platformGrantTiers(userId, reach)
        : scope.type === 'global'
          ? await this.roleResolution.globalGrantTiers(userId, reach)
          : await this.roleResolution.scopedGrantTiers(userId, scope, reach);
      if (PLATFORM_BILLING_READ_ACTIONS.has(action)) {
        const platform = await this.roleResolution.platformGrantTiers(userId, reach);
        tiers = [...new Set([...tiers, ...platform])];
      }
    } catch (error) {
      this.logger.error(
        `Role resolution failed for ${principal.subject} in ${scopeLabel(scope)}: ` +
          describeFailure(error),
      );
      return {
        allowed: false,
        reason: "could not resolve the principal's roles — denying by default",
      };
    }

    if (tiers.length === 0) {
      return {
        allowed: false,
        reason: `principal holds no role in ${scopeLabel(scope)}, so '${action}' is denied by default`,
      };
    }

    for (const tier of tiers) {
      let granted: boolean;
      try {
        granted = await this.policyEngine.grants(tier, action);
      } catch (error) {
        this.logger.error(
          `Policy engine unavailable while deciding '${action}' for ${principal.subject}: ` +
            describeFailure(error),
        );
        return { allowed: false, reason: 'policy engine unavailable — denying by default' };
      }

      if (granted) {
        return {
          allowed: true,
          reason: `role '${tier}' grants '${action}' in ${scopeLabel(scope)}`,
        };
      }
    }

    return {
      allowed: false,
      reason: `no role in [${tiers.join(', ')}] grants '${action}' in ${scopeLabel(scope)}`,
    };
  }
}
