import { Prisma } from '@prisma/client';
import { describe, expect, it } from 'vitest';

import { auditSubjectOf, NESTED, WORKSPACE_SECTIONS } from './workspace-content.js';

/** Everything an export of a workspace leaves out, and why. */
const LEFT_OUT: Record<string, string> = {
  Actor: 'named beside the items they acted on',
  AuditEvent: 'exported as the history, by the ids of the items',
  EventLogEntry: 'internal copy of the same changes, for rebuilding the graph',
  Outbox: 'internal delivery state',
  KnowledgeGraphProjectionCheckpoint: 'internal delivery state',
  RelationshipTypeDefinition: 'fixed vocabulary, the same everywhere',
  ParticipantCaptureToken: 'credential',
  SessionJoinLink: 'credential',
  SessionJoinAttempt: 'sign-in security data about other people',
  AuthSession: 'credential',
  AuthLoginAttempt: 'credential',
  StorageReservation: 'internal accounting',
  Erasure: 'exported as its history, which says who confirmed it',
  ErasureFile: 'internal delivery state',
  // Who may enter, not what is inside.
  User: 'an account',
  AccountAddress: 'an account',
  IdentityLink: 'an account',
  RemovedAddress: 'hashes of addresses, kept only so that nothing is sent to them',
  FormerWorkAddress: 'an account',
  RetiredIdentity: 'identities at the provider, kept only so that they open nothing again',
  IdentityProviderState: 'which copy of the identity provider is relied on',
  ProviderIdentity: 'ids and hashes about every tenant, for recovering the identity provider',
  IdentityBackup: 'which backups of the identity provider there are',
  WitnessBackup: 'which backups of this database there are',
  RestoredBackup: 'which backup this database was restored from',
  StoredBackup: 'which backups are in the store off this host',
  FileCopy: 'where the encrypted copy of a file is, and its wrapped key',
  FileCopyState: 'when every file last had a copy',
  FileProblem: 'whether a file can be served, which the list of unreadable files says',
  FileRecovery: 'whether the files were compared since the last recovery',
  QuarantinedFile: 'files of no record here, which may be of any tenant',
  ErasedFile: 'files that an erasure was to remove, for after a recovery',
  DatabaseSeal: 'which database this is, and nothing in it',
  SecurityJournalEntry: 'ids and hashes about every tenant, for recovering a lost database',
  SecurityJournalState: 'how much of that has been sent to the archive',
  UnconfirmedRequest: 'hashes of requests about every tenant, until the archive has what they did',
  Organisation: 'its container',
  OrganisationMembership: 'membership',
  WorkspaceMembership: 'membership',
  WorkspaceProfile: 'membership',
  RoleAssignment: 'membership',
  WorkspaceInvitation: 'membership',
  InvitationNotification: 'membership',
  // The platform's commercial records about an organisation.
  Tenant: 'commercial',
  Plan: 'commercial',
  PlanPrice: 'commercial',
  EntitlementDefinition: 'commercial',
  PlanEntitlement: 'commercial',
  ResourceProfile: 'commercial',
  BillingAccount: 'commercial',
  Invoice: 'commercial',
  InvoiceRemittanceSnapshot: 'commercial',
  InvoiceLineItem: 'commercial',
  InvoiceNumberCounter: 'commercial',
  PurchaseOrder: 'commercial',
  PaymentMethod: 'commercial',
  Payment: 'commercial',
  Receipt: 'commercial',
  ReceiptNumberCounter: 'commercial',
  Agreement: 'commercial',
  CommercialChangeRequest: 'commercial',
  Subscription: 'commercial',
  SubscriptionEntitlementOverride: 'commercial',
};

describe('workspace export', () => {
  it('decides about every model there is, so a new one cannot be forgotten', () => {
    const decided = [...Object.keys(WORKSPACE_SECTIONS), ...NESTED, ...Object.keys(LEFT_OUT)];
    expect(decided.sort()).toEqual(Object.values(Prisma.ModelName).sort());
  });

  it('finds the history of everything but what has none of its own', () => {
    const exported = [...Object.keys(WORKSPACE_SECTIONS), ...NESTED];
    expect(exported.filter((model) => auditSubjectOf(model) === null)).toEqual(['Source']);
  });
});
