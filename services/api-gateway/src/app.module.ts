/**
 * Composition root.
 *
 * Every adapter is bound here and nowhere else, so "what implementation is
 * actually running?" has one answer in one file (ADR-0003).
 */

import { APP_INTERCEPTOR } from '@nestjs/core';
import { Module, type MiddlewareConsumer, type NestModule } from '@nestjs/common';

import { loadConfigOrExit, type WitnessConfig } from '@witness/config';

import {
  AuthenticationController,
  CurrentUserController,
  SignInsController,
} from './authn/authentication.controller.js';
import { AuthenticationService } from './authn/authentication.service.js';
import { DevelopmentIdentityProviderAdapter } from './authn/development-identity-provider.adapter.js';
import { IdentityProviderPort } from './authn/identity-provider.port.js';
import { KeycloakOidcAdapter } from './authn/keycloak-oidc.adapter.js';
import { SessionService } from './authn/session.service.js';
import { SignInsService } from './authn/sign-ins.service.js';
import { AuthorizationPort } from './authz/authorization.port.js';
import { PolicyEngineService } from './authz/policy-engine.service.js';
import { PolicyEnforcementService } from './authz/policy-enforcement.service.js';
import { RoleResolutionService } from './authz/role-resolution.service.js';
import { SessionAuthenticator } from './authz/session-authenticator.js';
import { SessionBackedAuthorizationAdapter } from './authz/session-backed.adapter.js';
import { AgendaItemsController } from './agenda-items/agenda-items.controller.js';
import { AgendaItemsService } from './agenda-items/agenda-items.service.js';
import { ConsentPolicyService } from './consent/consent-policy.service.js';
import { CommercialEntitlementService } from './commercial/commercial-entitlement.service.js';
import {
  BillingController,
  CommercialConfigurationController,
  OperatorCommercialConfigurationController,
  PublicCommercialController,
} from './commercial/commercial.controller.js';
import { CommercialCatalogueService } from './commercial/commercial-catalogue.service.js';
import { CommercialOverrideService } from './commercial/commercial-override.service.js';
import { EffectiveCommercialConfigurationService } from './commercial/effective-commercial-configuration.service.js';
import { ConsentTemplatesController } from './consent-templates/consent-templates.controller.js';
import { ConsentTemplatesService } from './consent-templates/consent-templates.service.js';
import { EvidenceController } from './evidence/evidence.controller.js';
import { EvidenceAttachmentService } from './evidence/evidence-attachment.service.js';
import { EvidenceLinkService } from './evidence/evidence-link.service.js';
import { EvidenceReviewController } from './evidence/evidence-review.controller.js';
import { EvidenceReviewService } from './evidence/evidence-review.service.js';
import { EvidenceService } from './evidence/evidence.service.js';
import { TranscriptService } from './evidence/transcript.service.js';
import { LlmPort } from './summarization/llm.port.js';
import { OllamaLlmAdapter } from './summarization/ollama.adapter.js';
import { OutcomeCandidateController } from './summarization/outcome-candidate.controller.js';
import { OutcomeCandidateService } from './summarization/outcome-candidate.service.js';
import { SessionSummaryController } from './summarization/session-summary.controller.js';
import { SessionSummaryService } from './summarization/session-summary.service.js';
import { LocalWhisperAdapter } from './transcription/local-whisper.adapter.js';
import { TranscriptionPort } from './transcription/transcription.port.js';
import { S3StorageAdapter } from './storage/s3-storage.adapter.js';
import { StoragePort } from './storage/storage.port.js';
import { HealthController } from './health/health.controller.js';
import { ConcurrencyLimiter } from './infrastructure/concurrency-limiter.js';
import { AccessGate, AccessGateMiddleware } from './infrastructure/access-gate.js';
import { JobRecoveryService } from './infrastructure/job-recovery.service.js';
import { ConfirmedChangesInterceptor } from './security-journal/confirmed-changes.interceptor.js';
import { IdentityProviderGate } from './identity-provider/identity-provider-gate.js';
import { SecurityJournalService } from './security-journal/security-journal.service.js';
import { OperatorAlertsService } from './observability/operator-alerts.service.js';
import { PrismaService } from './infrastructure/prisma.service.js';
import { OrganisationInvitationsController } from './organisation-invitations/organisation-invitations.controller.js';
import { OrganisationInvitationsService } from './organisation-invitations/organisation-invitations.service.js';
import { OrganisationMembershipsController } from './organisation-memberships/organisation-memberships.controller.js';
import { OrganisationMembershipsService } from './organisation-memberships/organisation-memberships.service.js';
import { OrganisationRoleAssignmentsController } from './organisation-role-assignments/organisation-role-assignments.controller.js';
import { OrganisationRoleAssignmentsService } from './organisation-role-assignments/organisation-role-assignments.service.js';
import { OrganisationsController } from './organisations/organisations.controller.js';
import { OrganisationsService } from './organisations/organisations.service.js';
import { ProvisioningPort } from './provisioning/provisioning.port.js';
import { SharedRuntimeProvisioningAdapter } from './provisioning/shared-runtime-provisioning.adapter.js';
import { TenantProvisioningService } from './provisioning/tenant-provisioning.service.js';
import { StorageReconciliationService } from './organisations/storage-reconciliation.service.js';
import { StorageQuotaService } from './organisations/storage-quota.service.js';
import { OrganisationUsageService } from './organisations/organisation-usage.service.js';
import { OutcomesController } from './outcomes/outcomes.controller.js';
import { OutcomesService } from './outcomes/outcomes.service.js';
import { OutcomeSupportService } from './outcomes/outcome-support.service.js';
import { ParticipantConsentRecordsController } from './participant-consent-records/participant-consent-records.controller.js';
import { ParticipantConsentRecordsService } from './participant-consent-records/participant-consent-records.service.js';
import { ParticipantsController } from './participants/participants.controller.js';
import { ParticipantsService } from './participants/participants.service.js';
import { RecordsController } from './records/records.controller.js';
import { ReportsController } from './reports/reports.controller.js';
import { ReportsService } from './reports/reports.service.js';
import { RecordsService } from './records/records.service.js';
import { ResourcesController } from './resources/resources.controller.js';
import { ResourcesService } from './resources/resources.service.js';
import { RolesController } from './roles/roles.controller.js';
import { SearchController } from './search/search.controller.js';
import { SearchService } from './search/search.service.js';
import { SessionConsentConfigurationController } from './session-consent-configuration/session-consent-configuration.controller.js';
import { SessionConsentConfigurationService } from './session-consent-configuration/session-consent-configuration.service.js';
import { SessionsController } from './sessions/sessions.controller.js';
import { SessionsService } from './sessions/sessions.service.js';
import {
  SessionJoinController,
  SessionJoinLinksController,
} from './session-join/session-join.controller.js';
import { SessionJoinService } from './session-join/session-join.service.js';
import {
  ParticipantCaptureController,
  CaptureAttachmentGuard,
} from './session-join/participant-capture.controller.js';
import { ParticipantCaptureService } from './session-join/participant-capture.service.js';
import { WITNESS_CONFIG } from './tokens.js';
import { UsersController } from './users/users.controller.js';
import { UsersService } from './users/users.service.js';
import { WorkspaceMembershipsController } from './workspace-memberships/workspace-memberships.controller.js';
import { WorkspaceMembershipsService } from './workspace-memberships/workspace-memberships.service.js';
import { ExportsController } from './exports/exports.controller.js';
import { ExportsService } from './exports/exports.service.js';
import { InstitutionalExportService } from './exports/institutional-export.service.js';
import { PersonalExportService } from './personal-workspaces/personal-export.service.js';
import { PersonalWorkspacesService } from './personal-workspaces/personal-workspaces.service.js';
import { RetentionController } from './retention/retention.controller.js';
import { ErasureCleanupService } from './retention/erasure-cleanup.service.js';
import { ErasureService } from './retention/erasure.service.js';
import { RetentionService } from './retention/retention.service.js';
import { WorkspaceProfilesController } from './workspace-profiles/workspace-profiles.controller.js';
import { WorkspaceProfilesService } from './workspace-profiles/workspace-profiles.service.js';
import { WorkspaceRoleAssignmentsController } from './workspace-role-assignments/workspace-role-assignments.controller.js';
import { WorkspaceRoleAssignmentsService } from './workspace-role-assignments/workspace-role-assignments.service.js';
import {
  WorkspaceInvitationsController,
  WorkspaceInvitationTokenController,
} from './workspace-invitations/workspace-invitations.controller.js';
import { WorkspaceInvitationsService } from './workspace-invitations/workspace-invitations.service.js';
import { WorkspacesController } from './workspaces/workspaces.controller.js';
import { WorkspacesService } from './workspaces/workspaces.service.js';
import { KnowledgeDomainsController } from './knowledge/knowledge-domains.controller.js';
import { KnowledgeDomainsService } from './knowledge/knowledge-domains.service.js';
import { KnowledgeEntitiesController } from './knowledge/knowledge-entities.controller.js';
import { KnowledgeEntitiesService } from './knowledge/knowledge-entities.service.js';
import {
  KnowledgeCandidatesController,
  KnowledgeAssertionsController,
} from './knowledge/knowledge-candidates.controller.js';
import { KnowledgeCandidatesService } from './knowledge/knowledge-candidates.service.js';
import { KnowledgeGraphQueryController } from './knowledge/knowledge-graph-query.controller.js';
import { KnowledgeGraphQueryService } from './knowledge/knowledge-graph-query.service.js';
import { InvoicesController } from './invoices/invoices.controller.js';
import { InvoicesService } from './invoices/invoices.service.js';
import { ManualSettlementService } from './invoices/manual-settlement.service.js';
import { AgreementsController } from './agreements/agreements.controller.js';
import { AgreementsService } from './agreements/agreements.service.js';
import { OperatorController } from './operator/operator.controller.js';
import { OperatorOriginationController } from './operator/operator-origination.controller.js';
import { OperatorService } from './operator/operator.service.js';
import { PlatformRolesController } from './platform-roles/platform-roles.controller.js';
import { PlatformRolesService } from './platform-roles/platform-roles.service.js';
import { MailerService } from './infrastructure/mailer.js';

@Module({
  controllers: [
    HealthController,
    RecordsController,
    OrganisationsController,
    WorkspacesController,
    ExportsController,
    UsersController,
    OrganisationInvitationsController,
    OrganisationMembershipsController,
    WorkspaceMembershipsController,
    WorkspaceProfilesController,
    RetentionController,
    RolesController,
    OrganisationRoleAssignmentsController,
    WorkspaceRoleAssignmentsController,
    WorkspaceInvitationsController,
    WorkspaceInvitationTokenController,
    SessionsController,
    ParticipantsController,
    SessionJoinLinksController,
    SessionJoinController,
    ParticipantCaptureController,
    ConsentTemplatesController,
    SessionConsentConfigurationController,
    ParticipantConsentRecordsController,
    AgendaItemsController,
    ResourcesController,
    EvidenceController,
    EvidenceReviewController,
    OutcomesController,
    ReportsController,
    SessionSummaryController,
    OutcomeCandidateController,
    SearchController,
    AuthenticationController,
    CurrentUserController,
    SignInsController,
    PublicCommercialController,
    BillingController,
    CommercialConfigurationController,
    OperatorCommercialConfigurationController,
    InvoicesController,
    AgreementsController,
    OperatorController,
    OperatorOriginationController,
    PlatformRolesController,
    KnowledgeDomainsController,
    KnowledgeEntitiesController,
    KnowledgeCandidatesController,
    KnowledgeGraphQueryController,
    KnowledgeAssertionsController,
  ],
  providers: [
    PrismaService,
    AccessGate,
    SecurityJournalService,
    IdentityProviderGate,
    { provide: APP_INTERCEPTOR, useClass: ConfirmedChangesInterceptor },
    OperatorAlertsService,
    JobRecoveryService,
    {
      provide: ConcurrencyLimiter,
      inject: [WITNESS_CONFIG],
      useFactory: (config: WitnessConfig): ConcurrencyLimiter =>
        new ConcurrencyLimiter(config.localInferenceConcurrency),
    },
    RecordsService,
    OrganisationsService,
    StorageQuotaService,
    StorageReconciliationService,
    TenantProvisioningService,
    { provide: ProvisioningPort, useClass: SharedRuntimeProvisioningAdapter },
    OrganisationUsageService,
    CommercialEntitlementService,
    CommercialCatalogueService,
    EffectiveCommercialConfigurationService,
    CommercialOverrideService,
    InvoicesService,
    ManualSettlementService,
    AgreementsService,
    OperatorService,
    PlatformRolesService,
    KnowledgeDomainsService,
    KnowledgeEntitiesService,
    KnowledgeCandidatesService,
    KnowledgeGraphQueryService,
    MailerService,
    WorkspacesService,
    UsersService,
    OrganisationInvitationsService,
    OrganisationMembershipsService,
    WorkspaceMembershipsService,
    WorkspaceProfilesService,
    RetentionService,
    ErasureService,
    ErasureCleanupService,
    PersonalWorkspacesService,
    ExportsService,
    InstitutionalExportService,
    PersonalExportService,
    OrganisationRoleAssignmentsService,
    WorkspaceRoleAssignmentsService,
    WorkspaceInvitationsService,
    SessionsService,
    ParticipantsService,
    SessionJoinService,
    ParticipantCaptureService,
    CaptureAttachmentGuard,
    ConsentTemplatesService,
    ConsentPolicyService,
    SessionConsentConfigurationService,
    ParticipantConsentRecordsService,
    AgendaItemsService,
    ResourcesService,
    EvidenceService,
    EvidenceAttachmentService,
    EvidenceLinkService,
    EvidenceReviewService,
    TranscriptService,
    SessionSummaryService,
    OutcomeCandidateService,
    SearchService,
    // Only implementation bound (ADR-0009: the sovereign profile makes zero
    // external calls, so a cloud transcription adapter has no legitimate
    // reason to exist here at all — see transcription.port.ts).
    { provide: TranscriptionPort, useClass: LocalWhisperAdapter },
    // Same reasoning, same shape — see summarization/llm.port.ts.
    { provide: LlmPort, useClass: OllamaLlmAdapter },
    {
      // `null` (not conditionally omitted) when object storage is not
      // enabled, so consumers can `@Inject(StoragePort)` unconditionally and
      // branch on the value — see storage.port.ts's file header for why the
      // sovereign profile never reaches the `S3StorageAdapter` branch here.
      provide: StoragePort,
      inject: [WITNESS_CONFIG],
      useFactory: (config: WitnessConfig): StoragePort | null =>
        config.objectStorageEnabled ? new S3StorageAdapter(config.s3) : null,
    },
    OutcomesService,
    OutcomeSupportService,
    ReportsService,
    SessionService,
    SignInsService,
    RoleResolutionService,
    PolicyEngineService,
    PolicyEnforcementService,
    SessionAuthenticator,
    {
      // Configuration is validated once, at construction. If it violates the
      // deployment-profile contract, loadConfigOrExit terminates the process
      // before a single request is accepted (ADR-0013).
      provide: WITNESS_CONFIG,
      useFactory: (): WitnessConfig => loadConfigOrExit(),
    },
    {
      // Bound in every profile now (Milestone 1.3): SessionBackedAuthorizationAdapter's
      // decide() is the shared, profile-independent role-grants table; its
      // authenticate() — the unverified dev-header path — only ever does
      // anything in the development profile, exactly as before.
      provide: AuthorizationPort,
      inject: [WITNESS_CONFIG],
      useFactory: (config: WitnessConfig): AuthorizationPort =>
        new SessionBackedAuthorizationAdapter(config.profile),
    },
    {
      // Selecting the adapter by profile here — rather than reading an env var
      // inside the adapter — keeps the decision visible at the composition
      // root, which is where someone auditing "how does this authenticate?"
      // will look first. `DevelopmentIdentityProviderAdapter` is the only
      // implementation available in this sandbox: it cannot run a live
      // Keycloak container (no working Docker daemon), so the real
      // `KeycloakOidcAdapter` is written and unit-tested but not
      // manually verified against a live IdP here — see the PR's Known
      // Limitations.
      provide: IdentityProviderPort,
      inject: [WITNESS_CONFIG],
      useFactory: (config: WitnessConfig): IdentityProviderPort => {
        if (config.profile === 'development') {
          return new DevelopmentIdentityProviderAdapter(
            config.profile,
            `http://localhost:${config.apiPort}`,
            config.jwtAudience,
          );
        }

        return new KeycloakOidcAdapter(
          config.oidcIssuer,
          config.oidcClientId,
          config.oidcClientSecret,
          config.jwtAudience,
        );
      },
    },
    {
      provide: AuthenticationService,
      inject: [
        PrismaService,
        IdentityProviderPort,
        SessionService,
        WITNESS_CONFIG,
        SignInsService,
        IdentityProviderGate,
      ],
      useFactory: (
        prisma: PrismaService,
        identityProvider: IdentityProviderPort,
        sessions: SessionService,
        config: WitnessConfig,
        signIns: SignInsService,
        gate: IdentityProviderGate,
      ): AuthenticationService =>
        new AuthenticationService(
          prisma,
          identityProvider,
          sessions,
          config.oidcRedirectUri,
          config.sessionTtlMinutes,
          signIns,
          gate,
        ),
    },
  ],
})
export class AppModule implements NestModule {
  configure(consumer: MiddlewareConsumer): void {
    consumer.apply(AccessGateMiddleware).exclude('health', 'ready').forRoutes('*');
  }
}
