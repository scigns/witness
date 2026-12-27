/**
 * @witness/contracts — the API surface, as types and runtime schemas.
 *
 * Apache-2.0, deliberately (ADR-0002). An integrator building against Witness
 * compiles this package into their own system; requiring them to adopt copyleft
 * in order to call an API would suppress exactly the ecosystem Witness needs.
 *
 * **This package must not import from any GPL workspace package.** Apache-2.0 code
 * can be consumed by GPL code; the reverse is not true. That is why the review
 * state union below is declared here rather than imported from `@witness/domain`,
 * even though the two must agree — `contracts.test.ts` in the API service asserts
 * they have not drifted, which is the correct place for a check that spans a
 * licence boundary.
 */

import { z } from 'zod';

export const REVIEW_STATES = ['draft', 'in_review', 'confirmed', 'corrected', 'rejected'] as const;
export type ReviewState = (typeof REVIEW_STATES)[number];

export const SOURCE_KINDS = ['meeting', 'document', 'correspondence', 'manual_entry'] as const;
export type SourceKind = (typeof SOURCE_KINDS)[number];

export const ACTOR_KINDS = ['human', 'model', 'system'] as const;
export type ActorKind = (typeof ACTOR_KINDS)[number];

/** How far an actor's name can be relied on to say who acted. */
export const ACTOR_ATTRIBUTIONS = [
  'verified_account',
  'access_link',
  'self_declared',
  'anonymous',
  'automated',
  'unverified_history',
] as const;
export type ActorAttribution = (typeof ACTOR_ATTRIBUTIONS)[number];

/**
 * What to say beside an actor's name so that nobody reads more certainty into
 * it than the record supports. Empty for a signed-in account, and for an
 * anonymous participant, whose name already says so.
 */
export function attributionNote(actor: {
  kind?: ActorKind;
  attribution: ActorAttribution;
}): string {
  switch (actor.attribution) {
    case 'automated':
      return actor.kind === 'model' ? ' (AI model, as reported)' : ' (automated)';
    case 'access_link':
      return ' (through a link, identity not verified)';
    case 'self_declared':
      return ' (self-declared name, identity not verified)';
    case 'unverified_history':
      return ' (matched by name only, identity not verified)';
    case 'verified_account':
    case 'anonymous':
      return '';
  }
}

export const ACCOUNT_STATES = ['invited', 'active', 'suspended', 'deactivated'] as const;
export type AccountState = (typeof ACCOUNT_STATES)[number];

export const MEMBERSHIP_STATES = ['invited', 'on_hold', 'active', 'suspended', 'revoked'] as const;
export type MembershipState = (typeof MEMBERSHIP_STATES)[number];

export const WITNESS_ROLES = [
  'admin',
  'facilitator',
  'contributor',
  'reviewer',
  'participant',
  'reader',
  // Knowledge Steward (ADR-0026 point 8) — mirrors @witness/domain's
  // WITNESS_ROLES; kept as a separate literal here per this package's
  // deliberate independence from the GPL domain package (see file header).
  'steward',
  // Billing manager (Phase 5, Workstream 2.3) — organisation-scoped billing
  // authority (issue/render invoices, settle payments) separate from
  // generic organisation admin. Its own tier, the same "narrower than
  // admin" precedent Knowledge Steward already established; see
  // role-resolution.service.ts's ROLE_TO_TIER.
  'billing_manager',
] as const;
export type WitnessRole = (typeof WITNESS_ROLES)[number];

/**
 * External-collaborator workspace invitation (ADR-0028) — mirrors
 * @witness/domain's `WorkspaceInvitationStatus`/`AffiliationType`, kept as
 * separate literals here per this package's deliberate independence from
 * the GPL domain package (see file header).
 */
export const WORKSPACE_INVITATION_STATUSES = [
  'pending',
  'accepted',
  'declined',
  'expired',
  'revoked',
] as const;
export type WorkspaceInvitationStatus = (typeof WORKSPACE_INVITATION_STATUSES)[number];

export const AFFILIATION_TYPES = [
  'organisation',
  'independent',
  'community',
  'undisclosed',
] as const;
export type AffiliationType = (typeof AFFILIATION_TYPES)[number];

// ─── Requests ────────────────────────────────────────────────────────────────

export const createRecordRequestSchema = z.object({
  title: z.string().trim().min(1, 'A title is required').max(200),
  body: z.string().trim().min(1, 'Content is required'),
  source: z.object({
    kind: z.enum(SOURCE_KINDS),
    label: z.string().trim().min(1, 'A source label is required').max(300),
    occurredAt: z.string().datetime({ offset: true }),
  }),
});
export type CreateRecordRequest = z.infer<typeof createRecordRequestSchema>;

export const reviewActionSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('submit') }),
  z.object({ action: z.literal('confirm') }),
  z.object({ action: z.literal('correct'), body: z.string().trim().min(1) }),
  z.object({ action: z.literal('reject'), reason: z.string().trim().min(1) }),
  z.object({ action: z.literal('reopen'), reason: z.string().trim().min(1) }),
]);
export type ReviewAction = z.infer<typeof reviewActionSchema>;

// Mirrors @witness/domain's INSTITUTIONAL_PROFILES — declared here rather
// than imported, the same reasoning this file already applies to other
// unions shared with the domain layer (see the file header).
export const institutionalProfileSchema = z.enum(['general', 'spc', 'fta', 'moj', 'church']);

export const createOrganisationRequestSchema = z.object({
  name: z.string().trim().min(1, 'A name is required').max(200),
  // Mirrors prisma/bootstrap.ts's shape: a new organisation invites an
  // administrator at creation, the same way the deployment's first one was,
  // rather than being created with nobody able to sign in and manage it.
  administratorEmail: z.string().trim().toLowerCase().email('A valid email address is required'),
  administratorName: z.string().trim().min(1, 'A name is required').max(200),
  profile: institutionalProfileSchema.optional(),
  // Gigabytes in the request, converted to bytes at the application layer —
  // the same unit the operator override on an existing organisation's quota
  // already uses in the web form, matching what an operator actually thinks
  // in.
  storageQuotaGb: z.coerce.number().positive().optional(),
});
export type CreateOrganisationRequest = z.infer<typeof createOrganisationRequestSchema>;

export const createWorkspaceRequestSchema = z.object({
  name: z.string().trim().min(1, 'A name is required').max(200),
  organisationId: z.string().uuid('A valid organisation id is required'),
  description: z.string().trim().max(4000).optional(),
});
export type CreateWorkspaceRequest = z.infer<typeof createWorkspaceRequestSchema>;

export const updateWorkspaceRequestSchema = z.object({
  description: z.string().trim().max(4000).nullable(),
});
export type UpdateWorkspaceRequest = z.infer<typeof updateWorkspaceRequestSchema>;

export const updateOwnProfileRequestSchema = z.object({
  bio: z.string().trim().max(1000).nullable(),
});
export type UpdateOwnProfileRequest = z.infer<typeof updateOwnProfileRequestSchema>;

// ─── Sign-ins ────────────────────────────────────────────────────────────────

/** One way of signing in to the reader's own account. */
export interface SignInView {
  id: string;
  /** `null` until it is next used, for one from before addresses were kept. */
  email: string | null;
  addedAt: string;
  lastUsedAt: string | null;
  /** The one the reader is signed in with now. */
  current: boolean;
  /** Whether the provider vouches for that address now, so that it can be used. */
  emailConfirmed: boolean;
  /** An organisation provided it, so it can never be called personal. */
  institutional: boolean;
  /** Theirs alone, they say. Only a sign-in like this can change the others. */
  personal: boolean;
  /** Where Witness writes to them. */
  notified: boolean;
}

export interface SignInsView {
  signIns: SignInView[];
  /** Whether the reader proved who they are recently enough to change these. */
  confirmed: boolean;
  /** Whether one of the others is personal, or was, so that this one cannot change these. */
  readOnly: boolean;
  /** Whether that one was lost in a restoration. Nothing here can replace it yet. */
  personalLost: boolean;
  /** Whether the one in use may be called personal as it is, or another is needed. */
  mayConfirmPersonal: boolean;
  /** Whether a work one may be added, with the one in use as the personal one. */
  mayAddWork: boolean;
}

/** Which of the two will still be theirs, whoever employs them. */
export const addSignInRequestSchema = z.object({ personal: z.enum(['new', 'current']) }).strict();
export type AddSignInRequest = z.infer<typeof addSignInRequestSchema>;

/** They alone control it: no employer can read its mailbox or reset its password. */
export const confirmPersonalSignInRequestSchema = z
  .object({ controlledByMeAlone: z.literal(true) })
  .strict();

/** Where Witness writes to: the address of one of the account's own sign-ins. */
export const setNotificationAddressRequestSchema = z
  .object({ signInId: z.string().uuid() })
  .strict();
export type SetNotificationAddressRequest = z.infer<typeof setNotificationAddressRequestSchema>;

export interface AddSignInView {
  redirectUrl: string;
}

// ─── Retention ───────────────────────────────────────────────────────────────

export const RETAINED_TYPES = ['co_design_session', 'record'] as const;
export type RetainedType = (typeof RETAINED_TYPES)[number];

/** `null` removes the period. */
export const setRetentionPeriodRequestSchema = z
  .object({ months: z.number().int().min(1).max(1200).nullable() })
  .strict();
export type SetRetentionPeriodRequest = z.infer<typeof setRetentionPeriodRequestSchema>;

/** `null` releases the hold. */
export const setRetentionHoldRequestSchema = z
  .object({ reason: z.string().trim().min(1).max(500).nullable() })
  .strict();
export type SetRetentionHoldRequest = z.infer<typeof setRetentionHoldRequestSchema>;

export interface RetentionItemView {
  type: RetainedType;
  id: string;
  title: string;
  /** When the session closed or the record was captured. */
  since: string;
  /** Why it may not be deleted, or `null` if it is not on hold. */
  holdReason: string | null;
}

/** What erasing an item takes with it, before anyone confirms. */
export interface ErasurePreviewView {
  /** Identifies exactly what is described here. Confirming sends it back. */
  plan: string;
  /** How many of each kind, by the name of the kind. */
  erased: Record<string, number>;
  /**
   * Knowledge also drawn from other sessions. It loses this source, and is
   * shown nowhere until a reviewer confirms it again.
   */
  quarantinedKnowledge: number;
  /** Uploads removed before Witness recorded their session: their titles stay. */
  untraceableUploads: number;
}

export const confirmErasureRequestSchema = z
  .object({ plan: z.string().regex(/^[\da-f]{64}$/u) })
  .strict();
export type ConfirmErasureRequest = z.infer<typeof confirmErasureRequestSchema>;

/** Erased from Witness, with copies elsewhere that it is still removing. */
export interface UnfinishedErasureView {
  id: string;
  type: RetainedType;
  confirmedAt: string;
  filesLeft: number;
}

export interface RetentionView {
  /** `null` where nobody has set a period, and so nothing is due. */
  months: number | null;
  /** Whatever is past the period or on hold, oldest first. */
  items: RetentionItemView[];
  /** Whether there are more than are listed. */
  more: boolean;
  unfinished: UnfinishedErasureView[];
}

const profileField = (max: number) => z.string().trim().max(max).nullable().optional();

/** How the caller is represented in one workspace. Omitted fields are unchanged; `null` clears. */
export const updateWorkspaceProfileRequestSchema = z
  .object({
    displayName: profileField(200),
    title: profileField(200),
    department: profileField(200),
    affiliation: profileField(300),
    responsibility: profileField(1000),
    qualifications: profileField(1000),
    contact: profileField(320),
  })
  .strict();
export type UpdateWorkspaceProfileRequest = z.infer<typeof updateWorkspaceProfileRequestSchema>;

export interface WorkspaceProfileDetailsView {
  displayName: string | null;
  title: string | null;
  department: string | null;
  affiliation: string | null;
  responsibility: string | null;
  qualifications: string | null;
  contact: string | null;
}

/** What the member lists show of a profile. The rest is returned to its owner only. */
export type WorkspaceProfileListingView = Pick<
  WorkspaceProfileDetailsView,
  'displayName' | 'title' | 'department' | 'affiliation'
>;

export interface WorkspaceProfileView extends WorkspaceProfileDetailsView {
  workspaceId: string;
  /** The account's own name, always shown beside a contextual one. */
  accountDisplayName: string;
}

export const createUserRequestSchema = z.object({
  email: z
    .string()
    .trim()
    .min(1, 'An email address is required')
    .max(320)
    .email('A valid email address is required'),
  displayName: z.string().trim().min(1, 'A display name is required').max(200),
});
export type CreateUserRequest = z.infer<typeof createUserRequestSchema>;

export const addMembershipRequestSchema = z.object({
  userId: z.string().uuid('A valid user id is required'),
});
export type AddMembershipRequest = z.infer<typeof addMembershipRequestSchema>;

/**
 * Onboard a brand-new person into one organisation in a single call: account,
 * membership and role assignment together. This is the organisation-scoped
 * counterpart to `createUserRequestSchema` — that request has no
 * organisation to scope to and so only ever reaches the `admin` tier through
 * the (deliberately unreachable) global grant resolution; this one is
 * authorised against the organisation itself, which an organisation
 * administrator does hold.
 */
export const inviteOrganisationUserRequestSchema = z.object({
  email: z
    .string()
    .trim()
    .min(1, 'An email address is required')
    .max(320)
    .email('A valid email address is required'),
  displayName: z.string().trim().min(1, 'A display name is required').max(200),
  role: z.enum(WITNESS_ROLES, { message: 'A recognised Witness role is required' }),
});
export type InviteOrganisationUserRequest = z.infer<typeof inviteOrganisationUserRequestSchema>;

/**
 * Mirrors the review-action pattern (`reviewActionSchema` above): a named
 * transition rather than a raw target state, so an invalid transition is a
 * validation error with a clear name rather than an opaque enum value.
 */
export const membershipActionSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('activate') }),
  z.object({ action: z.literal('suspend') }),
  z.object({ action: z.literal('revoke') }),
]);
export type MembershipAction = z.infer<typeof membershipActionSchema>;

/** `null` clears the end date and makes the membership open-ended again. */
export const setMembershipExpiryRequestSchema = z.object({
  expiresAt: z.string().datetime({ offset: true }).nullable(),
});
export type SetMembershipExpiryRequest = z.infer<typeof setMembershipExpiryRequestSchema>;

export const assignRoleRequestSchema = z.object({
  role: z.enum(WITNESS_ROLES, { message: 'A recognised Witness role is required' }),
});
export type AssignRoleRequest = z.infer<typeof assignRoleRequestSchema>;

/**
 * Invite an external collaborator (facilitator, reviewer or Knowledge
 * Steward from another organisation, or with no organisation at all) into
 * one workspace (ADR-0028). Deliberately distinct from
 * `inviteOrganisationUserRequestSchema`: no organisation-membership side
 * effect exists here at all, ever — see the workspace-invitation domain
 * module's file header for why this is a separate, more conservative flow.
 */
export const createWorkspaceInvitationRequestSchema = z.object({
  invitedEmail: z.string().trim().min(1, 'An email address is required').max(320).email(),
  invitedName: z.string().trim().max(200).optional(),
  role: z.enum(WITNESS_ROLES, { message: 'A recognised Witness role is required' }),
  affiliationType: z.enum(AFFILIATION_TYPES, {
    message: 'A recognised affiliation type is required',
  }),
  affiliationLabel: z.string().trim().max(300).optional(),
  message: z.string().trim().max(2000).optional(),
});
export type CreateWorkspaceInvitationRequest = z.infer<
  typeof createWorkspaceInvitationRequestSchema
>;

// ─── Commercial catalogue and billing (Commercial Foundation C2) ──────────

export const BILLING_INTERVALS = ['MONTHLY', 'YEARLY'] as const;
export type BillingInterval = (typeof BILLING_INTERVALS)[number];

export const PAYMENT_METHOD_CHOICES = ['CARD', 'BANK_TRANSFER', 'INVOICE'] as const;
export type PaymentMethodChoice = (typeof PAYMENT_METHOD_CHOICES)[number];

export const commercialChangeRequestSchema = z.union([
  z.object({
    action: z.literal('CHANGE_PLAN'),
    planCode: z.literal('FREE'),
    billingInterval: z.null(),
    paymentMethod: z.null(),
    idempotencyKey: z.string().uuid('A valid idempotency key is required'),
  }),
  z.object({
    action: z.literal('CHANGE_PLAN'),
    planCode: z.enum(['TEAM', 'ORGANISATION']),
    billingInterval: z.enum(BILLING_INTERVALS),
    paymentMethod: z.enum(PAYMENT_METHOD_CHOICES),
    idempotencyKey: z.string().uuid('A valid idempotency key is required'),
  }),
  z.object({
    action: z.literal('REQUEST_QUOTE'),
    planCode: z.literal('INSTITUTIONAL'),
    idempotencyKey: z.string().uuid('A valid idempotency key is required'),
  }),
  z.object({
    action: z.literal('CANCEL'),
    idempotencyKey: z.string().uuid('A valid idempotency key is required'),
  }),
]);
export type CommercialChangeRequest = z.infer<typeof commercialChangeRequestSchema>;

export interface PublicPlanPrice {
  interval: BillingInterval;
  currency: string;
  amountMinor: number;
  startingFrom: boolean;
}

export interface PublicPlanEntitlement {
  key: string;
  description: string;
  unit: string | null;
  value: boolean | number | string;
}

export interface PublicPlan {
  code: 'FREE' | 'TEAM' | 'ORGANISATION' | 'INSTITUTIONAL';
  name: string;
  description: string;
  quoteBased: boolean;
  prices: PublicPlanPrice[];
  entitlements: PublicPlanEntitlement[];
}

export interface PublicPlanCatalogue {
  currency: 'AUD';
  plans: PublicPlan[];
}

export interface CommercialChangeView {
  id: string;
  action: 'CHANGE_PLAN' | 'REQUEST_QUOTE' | 'CANCEL';
  requestedPlanCode: PublicPlan['code'] | null;
  billingInterval: BillingInterval | null;
  paymentMethod: PaymentMethodChoice | null;
  status: 'PENDING';
  sourceSubscriptionId: string;
  sourceSubscriptionUpdatedAt: string;
  effectiveAt: string | null;
  requestedAt: string;
}

export interface BillingOverview {
  organisationId: string;
  currentPlan: PublicPlan;
  subscription: {
    status: string;
    billingInterval: BillingInterval | null;
    currentPeriodStart: string;
    currentPeriodEnd: string | null;
    cancelAtPeriodEnd: boolean;
  };
  resolvedEntitlements: PublicPlanEntitlement[];
  usage: OrganisationUsage;
  availablePlans: PublicPlan[];
  pendingChange: CommercialChangeView | null;
  invoices: InvoiceSummaryView[];
}

// ─── Institutional invoice issuance (C3.3 / #114) ─────────────────────────

/** Supported invoice currencies and their ISO 4217 minor-unit exponents. */
export const INVOICE_CURRENCY_EXPONENTS = {
  AUD: 2,
  CAD: 2,
  CHF: 2,
  EUR: 2,
  GBP: 2,
  JPY: 0,
  KWD: 3,
  NZD: 2,
  SGD: 2,
  USD: 2,
} as const;
export type InvoiceCurrency = keyof typeof INVOICE_CURRENCY_EXPONENTS;

const invoiceMoneyMinorSchema = z.string().regex(/^\d+$/, 'Use non-negative integer minor units');
const invoiceCurrencySchema = z
  .string()
  .refine(
    (currency): currency is InvoiceCurrency =>
      Object.prototype.hasOwnProperty.call(INVOICE_CURRENCY_EXPONENTS, currency),
    {
      message: 'Use a supported ISO 4217 currency code',
    },
  );
const invoiceCustomerSchema = z
  .object({
    legalName: z.string().trim().min(1).max(200),
    businessIdentifier: z.string().trim().min(1).max(100).optional(),
    address: z.string().trim().min(1).max(1000),
    email: z.string().trim().email().max(320).optional(),
  })
  .strict();
const invoiceLineSchema = z
  .object({
    description: z.string().trim().min(1).max(500),
    quantity: invoiceMoneyMinorSchema,
    unitAmountMinor: invoiceMoneyMinorSchema,
    taxRateBasisPoints: z.number().int().min(0).max(10_000),
  })
  .strict();

export const issueInvoiceRequestSchema = z
  .object({
    idempotencyKey: z.string().uuid(),
    billingAccountId: z.string().uuid(),
    currency: invoiceCurrencySchema,
    customer: invoiceCustomerSchema,
    lines: z.array(invoiceLineSchema).min(1).max(100),
    dueAt: z.string().datetime({ offset: true }),
    customerReference: z.string().trim().min(1).max(200).optional(),
    purchaseOrderId: z.string().uuid().optional(),
    commercialChangeRequestId: z.string().uuid(),
  })
  .strict();
export type IssueInvoiceRequest = z.infer<typeof issueInvoiceRequestSchema>;

export interface InvoiceLineView {
  description: string;
  quantity: string;
  unitAmountMinor: string;
  taxRateBasisPoints: number;
  subtotalMinor: string;
  taxMinor: string;
  totalMinor: string;
}

export interface InvoiceView {
  id: string;
  organisationId: string;
  billingAccountId: string;
  status: string;
  currency: string;
  invoiceNumber: string;
  customerReference: string | null;
  purchaseOrderId: string | null;
  commercialChangeRequestId: string | null;
  supplier: {
    legalName: string;
    businessIdentifier: string | null;
    address: string;
    email: string;
  };
  customer: {
    legalName: string;
    businessIdentifier: string | null;
    address: string;
    email: string | null;
  };
  lines: InvoiceLineView[];
  subtotalMinor: string;
  taxMinor: string;
  totalMinor: string;
  issuedAt: string;
  dueAt: string;
  paidAt: string | null;
}

export interface InvoiceSummaryView {
  id: string;
  invoiceNumber: string;
  status: string;
  currency: string;
  totalMinor: string;
  issuedAt: string;
  dueAt: string;
  paidAt: string | null;
}

export const manualSettlementRequestSchema = z
  .object({
    amountMinor: invoiceMoneyMinorSchema,
    currency: invoiceCurrencySchema,
    receivedAt: z.string().datetime({ offset: true }),
    paymentMethod: z.literal('MANUAL_BANK_TRANSFER'),
    sourceReference: z.string().trim().min(1).max(200),
    idempotencyKey: z.string().uuid(),
  })
  .strict();
export type ManualSettlementRequest = z.infer<typeof manualSettlementRequestSchema>;

export interface ManualSettlementContextView {
  invoice: InvoiceView;
  commercialChange: CommercialChangeView;
  requestedPlan: PublicPlan;
}

/**
 * A distinct, customer-facing settlement confirmation (Phase 5, Workstream
 * 2.1) — never just "the payment row again". Always issued 1:1 with a
 * verified payment; see `@witness/domain`'s `createReceipt`.
 */
export interface ReceiptView {
  id: string;
  organisationId: string;
  invoiceId: string;
  paymentId: string;
  receiptNumber: string;
  amountMinor: string;
  currency: string;
  issuedAt: string;
}

export interface ManualSettlementResultView {
  payment: {
    id: string;
    status: 'VERIFIED';
    method: 'MANUAL_BANK_TRANSFER';
    sourceReference: string;
    amountMinor: string;
    currency: string;
    receivedAt: string;
    verifiedAt: string;
  };
  receipt: ReceiptView;
  invoice: InvoiceView;
  subscription: BillingOverview['subscription'];
  plan: PublicPlan;
  resolvedEntitlements: PublicPlanEntitlement[];
  effectiveAt: string;
}

export interface InvoiceRenderView extends InvoiceView {
  remittance: {
    accountName: string;
    routingIdentifier: string;
    accountNumber: string;
    paymentInstructions: string | null;
  };
}

/**
 * Everything `renderReceiptHtml` needs. Borrows its invoice's supplier and
 * customer snapshot rather than keeping its own — an issued invoice is
 * immutable (`prevent_issued_invoice_mutation`), so the identity facts at
 * settlement time are, by construction, the same ones at issuance time.
 */
export interface ReceiptRenderView extends ReceiptView {
  invoiceNumber: string;
  paymentMethod: 'MANUAL_BANK_TRANSFER';
  sourceReference: string;
  supplier: InvoiceView['supplier'];
  customer: InvoiceView['customer'];
}

/**
 * The commercial term an organisation's paid access is authorised under
 * (Phase 5, Workstream 2.4). `status` is what is stored; `effectiveStatus`
 * folds in a lapsed term (`termEnd` in the past) without Witness needing a
 * background job to keep an `EXPIRED` status in sync — see
 * `@witness/domain`'s `effectiveAgreementStatus`.
 */
export interface AgreementView {
  id: string;
  organisationId: string;
  billingAccountId: string;
  reference: string;
  status: 'ACTIVE' | 'TERMINATED' | 'SUPERSEDED';
  effectiveStatus: 'ACTIVE' | 'TERMINATED' | 'SUPERSEDED' | 'EXPIRED';
  termStart: string;
  termEnd: string | null;
  notes: string | null;
  previousAgreementId: string | null;
  statusChangedAt: string;
  statusReason: string | null;
  createdAt: string;
}

const agreementReferenceSchema = z.string().trim().min(1).max(200);
const agreementNotesSchema = z.string().trim().max(2000).nullable().optional();

export const createAgreementRequestSchema = z
  .object({
    reference: agreementReferenceSchema,
    termStart: z.string().datetime({ offset: true }),
    termEnd: z.string().datetime({ offset: true }).nullable().optional(),
    notes: agreementNotesSchema,
  })
  .strict();
export type CreateAgreementRequest = z.infer<typeof createAgreementRequestSchema>;

export const renewAgreementRequestSchema = z
  .object({
    reference: agreementReferenceSchema,
    termStart: z.string().datetime({ offset: true }),
    termEnd: z.string().datetime({ offset: true }).nullable().optional(),
    notes: agreementNotesSchema,
  })
  .strict();
export type RenewAgreementRequest = z.infer<typeof renewAgreementRequestSchema>;

export const terminateAgreementRequestSchema = z
  .object({
    reason: z.string().trim().min(1).max(500),
  })
  .strict();
export type TerminateAgreementRequest = z.infer<typeof terminateAgreementRequestSchema>;

// ─── Co-design sessions (BUILD_ROADMAP.md Milestone 2) ────────────────────────

export const SESSION_STATUSES = ['draft', 'scheduled', 'open', 'closed', 'archived'] as const;
export type SessionStatus = (typeof SESSION_STATUSES)[number];

export const SESSION_DELIVERY_MODES = [
  'in_person',
  'online',
  'hybrid',
  'asynchronous',
  'other',
] as const;
export type SessionDeliveryMode = (typeof SESSION_DELIVERY_MODES)[number];

export const SESSION_PARTICIPANT_VISIBILITIES = [
  'visible_to_all_participants',
  'facilitators_only',
] as const;
export type SessionParticipantVisibility = (typeof SESSION_PARTICIPANT_VISIBILITIES)[number];

export const SESSION_CONSENT_CONFIGURATION_STATES = ['not_configured', 'configured'] as const;
export type SessionConsentConfigurationState =
  (typeof SESSION_CONSENT_CONFIGURATION_STATES)[number];

/**
 * A suggested starting point for the frontend's session-type picker — NOT a
 * closed enum. The request schema below accepts any non-empty string up to
 * 100 characters: culturally specific practices such as "talanoa" are not
 * decorative labels for a generic workflow, and an organisation must be able
 * to name a protocol this list does not anticipate without engineering
 * involvement.
 */
export const SUGGESTED_SESSION_TYPES = [
  'co_design_workshop',
  'community_consultation',
  'talanoa',
  'policy_meeting',
  'focus_group',
  'interview',
  'training_workshop',
  'internal_planning_session',
  'formal_proceeding',
  'other',
] as const;

const sessionLanguagesSchema = z
  .array(z.string().trim().min(1).max(50))
  .max(20, 'At most 20 supported languages may be listed');

export const createCoDesignSessionRequestSchema = z.object({
  title: z.string().trim().min(1, 'A title is required').max(200),
  purpose: z.string().trim().min(1, 'A purpose is required').max(2000),
  description: z.string().trim().max(5000).optional(),
  sessionType: z.string().trim().min(1, 'A session type is required').max(100),
  location: z.string().trim().max(300).optional(),
  deliveryMode: z.enum(SESSION_DELIVERY_MODES),
  primaryFacilitatorId: z.string().uuid('A valid facilitator id is required'),
  supportedLanguages: sessionLanguagesSchema.optional(),
  culturalProtocolNotes: z.string().trim().max(5000).optional(),
  participantVisibility: z.enum(SESSION_PARTICIPANT_VISIBILITIES).optional(),
});
export type CreateCoDesignSessionRequest = z.infer<typeof createCoDesignSessionRequestSchema>;

/**
 * `expectedVersion` backs optimistic concurrency (`CoDesignSessionDetail.version`):
 * the client submits the version it last read, and the server rejects the
 * write with `409 STALE_VERSION` rather than silently overwriting a change
 * it never saw. Required, not optional — an update with no version to check
 * against defeats the purpose of asking for one.
 */
export const updateCoDesignSessionRequestSchema = z.object({
  title: z.string().trim().min(1).max(200).optional(),
  purpose: z.string().trim().min(1).max(2000).optional(),
  description: z.string().trim().max(5000).nullable().optional(),
  sessionType: z.string().trim().min(1).max(100).optional(),
  location: z.string().trim().max(300).nullable().optional(),
  deliveryMode: z.enum(SESSION_DELIVERY_MODES).optional(),
  supportedLanguages: sessionLanguagesSchema.optional(),
  culturalProtocolNotes: z.string().trim().max(5000).nullable().optional(),
  participantVisibility: z.enum(SESSION_PARTICIPANT_VISIBILITIES).optional(),
  primaryFacilitatorId: z.string().uuid().optional(),
  expectedVersion: z.number().int().positive(),
});
export type UpdateCoDesignSessionRequest = z.infer<typeof updateCoDesignSessionRequestSchema>;

/**
 * Mirrors `reviewActionSchema`: a named transition rather than a raw target
 * state, so an invalid transition is a validation error with a clear name
 * rather than an opaque status string. Every variant carries
 * `expectedVersion` for the same optimistic-concurrency reason as the update
 * schema above.
 */
export const sessionTransitionRequestSchema = z.discriminatedUnion('action', [
  z.object({
    action: z.literal('schedule'),
    startAt: z.string().datetime({ offset: true }),
    endAt: z.string().datetime({ offset: true }).optional(),
    timezone: z.string().trim().max(64).optional(),
    expectedVersion: z.number().int().positive(),
  }),
  z.object({ action: z.literal('unschedule'), expectedVersion: z.number().int().positive() }),
  z.object({ action: z.literal('open'), expectedVersion: z.number().int().positive() }),
  z.object({ action: z.literal('close'), expectedVersion: z.number().int().positive() }),
  z.object({
    action: z.literal('reopen'),
    reason: z.string().trim().min(1, 'A reason is required').max(2000),
    expectedVersion: z.number().int().positive(),
  }),
  z.object({ action: z.literal('archive'), expectedVersion: z.number().int().positive() }),
]);
export type SessionTransitionRequest = z.infer<typeof sessionTransitionRequestSchema>;

// ─── Session participants (BUILD_ROADMAP.md Milestone 3) ──────────────────────

export const PARTICIPANT_IDENTITY_MODES = ['named', 'pseudonymous', 'anonymous'] as const;
export type ParticipantIdentityMode = (typeof PARTICIPANT_IDENTITY_MODES)[number];

export const PARTICIPANT_IDENTITY_VISIBILITIES = [
  'visible_to_all_participants',
  'facilitators_only',
] as const;
export type ParticipantIdentityVisibility = (typeof PARTICIPANT_IDENTITY_VISIBILITIES)[number];

export const PARTICIPATION_MODES = [
  'in_person',
  'online',
  'hybrid',
  'asynchronous',
  'proxy',
  'other',
] as const;
export type ParticipationMode = (typeof PARTICIPATION_MODES)[number];

export const PARTICIPANT_INVITATION_STATUSES = [
  'not_invited',
  'invited',
  'accepted',
  'declined',
  'cancelled',
] as const;
export type ParticipantInvitationStatus = (typeof PARTICIPANT_INVITATION_STATUSES)[number];

export const PARTICIPANT_ATTENDANCE_STATUSES = [
  'expected',
  'present',
  'absent',
  'partially_attended',
  'left_early',
] as const;
export type ParticipantAttendanceStatus = (typeof PARTICIPANT_ATTENDANCE_STATUSES)[number];

/**
 * A participant's consent status at a glance — the states a record can be
 * in (`PARTICIPANT_CONSENT_RECORD_STATUSES` below) plus two states that
 * describe the *absence* of one: `not_configured` (the session has no
 * consent configuration yet) and `not_requested` (configured, but nothing
 * has been captured for this participant). Deliberately excludes
 * `superseded` — a superseded record is never the participant's *current*
 * position, only a step in its history, so it never appears as a summary.
 */
export const PARTICIPANT_CONSENT_STATUS_SUMMARIES = [
  'not_configured',
  'not_requested',
  'granted',
  'partially_granted',
  'refused',
  'withdrawn',
  'expired',
] as const;
export type ParticipantConsentStatusSummary = (typeof PARTICIPANT_CONSENT_STATUS_SUMMARIES)[number];

/**
 * A suggested starting point for the frontend's participant-type picker —
 * NOT a closed enum, same reasoning as `SUGGESTED_SESSION_TYPES`. Never
 * confuse this with a `WitnessRole` (`role.ts`): "interpreter" is a role a
 * person plays in a specific session, not a system authorisation grant.
 */
export const SUGGESTED_PARTICIPANT_TYPES = [
  'facilitator',
  'participant',
  'community_representative',
  'government_representative',
  'civil_society_representative',
  'researcher',
  'subject_matter_expert',
  'interpreter',
  'observer',
  'note_taker',
  'other',
] as const;

export const addSessionParticipantRequestSchema = z.object({
  linkedUserId: z.string().uuid().optional(),
  displayName: z.string().trim().min(1).max(200).optional(),
  preferredName: z.string().trim().max(200).optional(),
  pronouns: z.string().trim().max(50).optional(),
  affiliation: z.string().trim().max(300).optional(),
  participantType: z.string().trim().min(1, 'A participant type is required').max(100),
  participationMode: z.enum(PARTICIPATION_MODES),
  identityMode: z.enum(PARTICIPANT_IDENTITY_MODES),
  identityVisibility: z.enum(PARTICIPANT_IDENTITY_VISIBILITIES).optional(),
  languagePreference: z.string().trim().max(50).optional(),
  accessibilityRequirements: z.string().trim().max(2000).optional(),
});
export type AddSessionParticipantRequest = z.infer<typeof addSessionParticipantRequestSchema>;

export const updateSessionParticipantRequestSchema = z.object({
  displayName: z.string().trim().min(1).max(200).optional(),
  preferredName: z.string().trim().max(200).nullable().optional(),
  pronouns: z.string().trim().max(50).nullable().optional(),
  affiliation: z.string().trim().max(300).nullable().optional(),
  participantType: z.string().trim().min(1).max(100).optional(),
  participationMode: z.enum(PARTICIPATION_MODES).optional(),
  languagePreference: z.string().trim().max(50).nullable().optional(),
  accessibilityRequirements: z.string().trim().max(2000).nullable().optional(),
  expectedVersion: z.number().int().positive(),
});
export type UpdateSessionParticipantRequest = z.infer<typeof updateSessionParticipantRequestSchema>;

/**
 * Restricted — a caller needs `participant:manage_restricted`, not merely
 * `participant:update`, to reach this. Separate schema/endpoint from the
 * general update above so that permission is enforced independently, not
 * bundled into an action a lower-privileged caller might also send.
 */
export const updateParticipantNotesRequestSchema = z.object({
  facilitatorNotes: z.string().trim().max(5000).nullable(),
  expectedVersion: z.number().int().positive(),
});
export type UpdateParticipantNotesRequest = z.infer<typeof updateParticipantNotesRequestSchema>;

/**
 * Mirrors `sessionTransitionRequestSchema`: every state change that is not a
 * free-form field edit is a named action here, one endpoint, so the
 * lifecycle rules live in one place instead of being reimplemented per
 * route. `link_user`/`unlink_user` are bundled in even though they are not
 * strictly a state machine, for the same "one small transition surface"
 * reasoning.
 */
export const sessionParticipantTransitionRequestSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('invite'), expectedVersion: z.number().int().positive() }),
  z.object({
    action: z.literal('accept_invitation'),
    expectedVersion: z.number().int().positive(),
  }),
  z.object({
    action: z.literal('decline_invitation'),
    expectedVersion: z.number().int().positive(),
  }),
  z.object({
    action: z.literal('cancel_invitation'),
    expectedVersion: z.number().int().positive(),
  }),
  z.object({
    action: z.literal('record_attendance'),
    status: z.enum(PARTICIPANT_ATTENDANCE_STATUSES),
    expectedVersion: z.number().int().positive(),
  }),
  z.object({
    action: z.literal('change_identity_visibility'),
    identityVisibility: z.enum(PARTICIPANT_IDENTITY_VISIBILITIES),
    expectedVersion: z.number().int().positive(),
  }),
  z.object({
    action: z.literal('link_user'),
    linkedUserId: z.string().uuid('A valid user id is required'),
    expectedVersion: z.number().int().positive(),
  }),
  z.object({ action: z.literal('unlink_user'), expectedVersion: z.number().int().positive() }),
  z.object({
    action: z.literal('withdraw'),
    reason: z.string().trim().max(2000).optional(),
    expectedVersion: z.number().int().positive(),
  }),
  z.object({ action: z.literal('restore'), expectedVersion: z.number().int().positive() }),
]);
export type SessionParticipantTransitionRequest = z.infer<
  typeof sessionParticipantTransitionRequestSchema
>;

// ─── Governed QR/link session joining (Phase 5, Workstream 1.6) ───────────────
// Mirrors @witness/domain's `SessionJoinGovernanceMode`/`SessionJoinLinkStatus`,
// kept as separate literals here per this package's deliberate independence
// from the GPL domain package (see file header).

export const SESSION_JOIN_GOVERNANCE_MODES = [
  'invited_only',
  'verified_guest',
  'pseudonymous',
  'anonymous',
] as const;
export type SessionJoinGovernanceMode = (typeof SESSION_JOIN_GOVERNANCE_MODES)[number];

export const SESSION_JOIN_LINK_STATUSES = ['active', 'revoked', 'expired'] as const;
export type SessionJoinLinkStatus = (typeof SESSION_JOIN_LINK_STATUSES)[number];

export const createSessionJoinLinkRequestSchema = z.object({
  governanceMode: z.enum(SESSION_JOIN_GOVERNANCE_MODES, {
    message: 'A recognised governance mode is required',
  }),
  expiresInMinutes: z
    .number()
    .int()
    .min(5)
    .max(60 * 24 * 14),
  maxUses: z.number().int().positive().optional(),
});
export type CreateSessionJoinLinkRequest = z.infer<typeof createSessionJoinLinkRequestSchema>;

/** Administrator-facing roster row. Never carries the raw token; only `token` at creation time (see `SessionJoinLinkCreatedView`). */
export interface SessionJoinLinkView {
  id: string;
  sessionId: string;
  governanceMode: SessionJoinGovernanceMode;
  status: SessionJoinLinkStatus;
  createdByDisplayName: string;
  createdAt: string;
  expiresAt: string;
  revokedAt: string | null;
  maxUses: number | null;
  useCount: number;
}

/** Returned once, at creation — the only moment the raw token/join URL is ever available. */
export interface SessionJoinLinkCreatedView extends SessionJoinLinkView {
  token: string;
  joinPath: string;
}

/**
 * What a scanning client sees before joining (PART 1.5/1.6: full context up
 * front). Reachable without authentication — token possession alone is
 * enough to view this, though never enough to join in `invited_only` or
 * `verified_guest` mode without a matching signed-in session.
 */
export interface SessionJoinContextView {
  organisationName: string;
  workspaceName: string;
  sessionId: string;
  sessionTitle: string;
  facilitatorDisplayName: string;
  governanceMode: SessionJoinGovernanceMode;
  status: SessionJoinLinkStatus;
  sessionStatus: string;
  expiresAt: string;
  requiresSignIn: boolean;
  requiresDisplayName: boolean;
}

export const joinSessionRequestSchema = z.object({
  clientRequestId: z.string().uuid('A valid client request id is required'),
  displayName: z.string().trim().min(1).max(200).optional(),
});
export type JoinSessionRequest = z.infer<typeof joinSessionRequestSchema>;

export interface JoinSessionResult {
  participantId: string;
  sessionId: string;
  workspaceId: string;
  identityMode: ParticipantIdentityMode;
  displayName: string;
  /**
   * The credential this participant's device uses for every subsequent
   * capture action — never the join token itself, and never reusable to
   * join again. Store it (e.g. in IndexedDB, alongside the offline queue)
   * and send it back as `X-Witness-Capture-Token` on every
   * `/api/v1/participant-capture/*` call for the rest of the session.
   */
  captureToken: string;
}

// ─── Consent management (BUILD_ROADMAP.md Milestone 4) ────────────────────────

/**
 * The categories `ConsentPolicyService` (services/api-gateway) knows how to
 * answer structured questions about. NOT a closed enum — a template's
 * `categories` list may declare organisation-defined categories beyond
 * these, same reasoning as `SUGGESTED_SESSION_TYPES` — so request schemas
 * below accept any non-empty category string, not `z.enum(WELL_KNOWN_CONSENT_CATEGORIES)`.
 */
export const WELL_KNOWN_CONSENT_CATEGORIES = [
  'participation',
  'audio_recording',
  'video_recording',
  'photography',
  'evidence_submission',
  'transcription',
  'ai_processing',
  'attributed_quotation',
  'anonymous_quotation',
  'internal_use',
  'external_reporting',
  'publication',
  'research_use',
  'future_reuse',
  'knowledge_graph_inclusion',
  'follow_up_contact',
] as const;

export const CONSENT_TEMPLATE_STATUSES = ['draft', 'active', 'retired'] as const;
export type ConsentTemplateStatus = (typeof CONSENT_TEMPLATE_STATUSES)[number];

/**
 * The `SessionConsentConfiguration` aggregate's own status — deliberately
 * named "STATUSES"/"Status" rather than "STATES"/"State" to keep it
 * distinct from `SESSION_CONSENT_CONFIGURATION_STATES`/
 * `SessionConsentConfigurationState` above, which describes a *session's*
 * `consentConfigurationState` field (`not_configured`/`configured`), not
 * this aggregate's own lifecycle. The same naming split exists in
 * `packages/domain/src/session-consent-configuration.ts`.
 */
export const SESSION_CONSENT_CONFIGURATION_STATUSES = ['draft', 'active', 'retired'] as const;
export type SessionConsentConfigurationStatus =
  (typeof SESSION_CONSENT_CONFIGURATION_STATUSES)[number];

export const PARTICIPANT_CONSENT_RECORD_STATUSES = [
  'granted',
  'partially_granted',
  'refused',
  'withdrawn',
  'expired',
  'superseded',
] as const;
export type ParticipantConsentRecordStatus = (typeof PARTICIPANT_CONSENT_RECORD_STATUSES)[number];

const consentTemplateCategoryRequestSchema = z.object({
  category: z.string().trim().min(1, 'A category name is required').max(100),
  required: z.boolean(),
});

export const createConsentTemplateRequestSchema = z.object({
  name: z.string().trim().min(1, 'A name is required').max(200),
  purpose: z.string().trim().min(1, 'A purpose is required').max(2000),
  description: z.string().trim().max(5000).optional(),
  plainLanguageSummary: z.string().trim().min(1, 'A plain-language summary is required').max(5000),
  supportedLanguages: z
    .array(z.string().trim().min(1).max(50))
    .min(1, 'At least one supported language is required')
    .max(20),
  categories: z
    .array(consentTemplateCategoryRequestSchema)
    .min(1, 'At least one category is required')
    .max(40),
  workspaceId: z.string().uuid().optional(),
  validFrom: z.string().datetime({ offset: true }).optional(),
  validUntil: z.string().datetime({ offset: true }).optional(),
});
export type CreateConsentTemplateRequest = z.infer<typeof createConsentTemplateRequestSchema>;

/**
 * Every field is optional and, when omitted, the new version inherits the
 * previous version's value (`createNewTemplateVersion` in the domain
 * layer) — `organisationId`/`workspaceId` are never included here because
 * they cannot change between versions of the same family.
 */
export const createConsentTemplateVersionRequestSchema = z.object({
  name: z.string().trim().min(1).max(200).optional(),
  purpose: z.string().trim().min(1).max(2000).optional(),
  description: z.string().trim().max(5000).nullable().optional(),
  plainLanguageSummary: z.string().trim().min(1).max(5000).optional(),
  supportedLanguages: z.array(z.string().trim().min(1).max(50)).min(1).max(20).optional(),
  categories: z.array(consentTemplateCategoryRequestSchema).min(1).max(40).optional(),
  validFrom: z.string().datetime({ offset: true }).nullable().optional(),
  validUntil: z.string().datetime({ offset: true }).nullable().optional(),
});
export type CreateConsentTemplateVersionRequest = z.infer<
  typeof createConsentTemplateVersionRequestSchema
>;

/**
 * Mirrors `membershipActionSchema`: a named lifecycle transition rather than
 * a raw target status. `expectedRevision` — not `expectedVersion` — backs
 * optimistic concurrency here, because `ConsentTemplate.revision` (not
 * `.version`, which is the template's own content-version number) is the
 * field this action bumps; see the domain layer's doc comment on why the
 * two are named differently.
 */
export const consentTemplateActionSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('activate'), expectedRevision: z.number().int().positive() }),
  z.object({ action: z.literal('retire'), expectedRevision: z.number().int().positive() }),
]);
export type ConsentTemplateAction = z.infer<typeof consentTemplateActionSchema>;

export const configureSessionConsentRequestSchema = z.object({
  consentTemplateId: z.string().uuid('A valid consent template id is required'),
  requiredCategories: z
    .array(z.string().trim().min(1).max(100))
    .min(1, 'At least one required category is needed'),
  optionalCategories: z.array(z.string().trim().min(1).max(100)).optional(),
  facilitatorInstructions: z.string().trim().max(5000).optional(),
  participantIntroduction: z.string().trim().max(5000).optional(),
  effectiveDate: z.string().datetime({ offset: true }).optional(),
});
export type ConfigureSessionConsentRequest = z.infer<typeof configureSessionConsentRequestSchema>;

export const reconfigureSessionConsentRequestSchema = configureSessionConsentRequestSchema.extend({
  expectedVersion: z.number().int().positive(),
});
export type ReconfigureSessionConsentRequest = z.infer<
  typeof reconfigureSessionConsentRequestSchema
>;

const consentCategoryDecisionRequestSchema = z.object({
  category: z.string().trim().min(1, 'A category name is required').max(100),
  granted: z.boolean(),
});

/**
 * Captures a participant's consent — used both for a first-time capture and,
 * with a different endpoint, to amend an existing record (the domain layer's
 * `supersedeConsentRecord` + fresh `captureParticipantConsent` pair share
 * this same input shape, so one schema serves both).
 */
export const captureParticipantConsentRequestSchema = z.object({
  categoryDecisions: z
    .array(consentCategoryDecisionRequestSchema)
    .min(1, 'At least one category decision is required'),
  captureMethod: z.string().trim().min(1, 'A capture method is required').max(100),
  language: z.string().trim().max(50).optional(),
  expiresAt: z.string().datetime({ offset: true }).optional(),
  acknowledgementReference: z.string().trim().max(300).optional(),
});
export type CaptureParticipantConsentRequest = z.infer<
  typeof captureParticipantConsentRequestSchema
>;

export const withdrawParticipantConsentRequestSchema = z.object({
  reason: z.string().trim().max(2000).optional(),
  expectedVersion: z.number().int().positive(),
});
export type WithdrawParticipantConsentRequest = z.infer<
  typeof withdrawParticipantConsentRequestSchema
>;

// ─── Participant self-capture (Phase 5, Workstream 1.1-1.4) ───────────────────
// Reachable by capture-token possession alone, the same discipline as
// session joining above — a participant who joined pseudonymously or
// anonymously has no Witness account and therefore no Casbin-tier grant to
// check; the token itself is the only authority.

export interface ParticipantCaptureContextView {
  sessionId: string;
  sessionTitle: string;
  sessionStatus: string;
  facilitatorDisplayName: string;
  participantId: string;
  displayName: string;
  identityMode: ParticipantIdentityMode;
  consentStatusSummary: ParticipantConsentStatusSummary;
  requiredConsentCategories: string[];
}

export const participantCaptureEvidenceRequestSchema = z.object({
  evidenceType: z.string().trim().min(1, 'An evidence type is required').max(100),
  title: z.string().trim().min(1, 'A title is required').max(300),
  content: z.string().trim().min(1, 'Content is required').max(20000),
  language: z.string().trim().max(50).optional(),
  sessionOffsetSeconds: z.number().int().min(0).optional(),
  tags: z.array(z.string().trim().min(1).max(60)).max(20).optional(),
  /** Same idempotent-retry convention as `captureEvidenceRequestSchema`. */
  clientRequestId: z.string().uuid('A valid client request id is required'),
});
export type ParticipantCaptureEvidenceRequest = z.infer<
  typeof participantCaptureEvidenceRequestSchema
>;

export interface ParticipantCaptureEvidenceResult {
  evidenceId: string;
  reviewStatus: string;
}

export const participantCaptureConsentRequestSchema = z.object({
  categoryDecisions: z
    .array(consentCategoryDecisionRequestSchema)
    .min(1, 'At least one category decision is required'),
});
export type ParticipantCaptureConsentRequest = z.infer<
  typeof participantCaptureConsentRequestSchema
>;

// ─── Evidence capture (BUILD_ROADMAP.md Milestone 5) ───────────────────────────

/**
 * The evidence types a facilitator can pick from. NOT a closed enum — see
 * `EVIDENCE_TYPES`'s doc comment in `packages/domain/src/evidence.ts` for
 * why request schemas below accept any non-empty string, not
 * `z.enum(SUGGESTED_EVIDENCE_TYPES)`.
 */
export const SUGGESTED_EVIDENCE_TYPES = [
  'observation',
  'quote',
  'idea',
  'concern',
  'need',
  'barrier',
  'opportunity',
  'risk',
  'question',
  'disagreement',
  'consensus',
  'decision_candidate',
  'commitment_candidate',
  'action_candidate',
  'recommendation',
  'facilitator_note',
  'document_reference',
  'link',
  'other',
] as const;

export const EVIDENCE_REVIEW_STATUSES = [
  'draft',
  'submitted',
  'under_review',
  'needs_clarification',
  'validated',
  'rejected',
  'withdrawn',
] as const;
export type EvidenceReviewStatus = (typeof EVIDENCE_REVIEW_STATUSES)[number];

export const EVIDENCE_VERIFICATION_STATUSES = ['unverified', 'verified', 'disputed'] as const;
export type EvidenceVerificationStatus = (typeof EVIDENCE_VERIFICATION_STATUSES)[number];

export const EVIDENCE_ATTRIBUTION_MODES = [
  'attributed',
  'pseudonymous',
  'anonymous',
  'facilitator_observation',
  'institutional_source',
  'unattributed',
] as const;
export type EvidenceAttributionMode = (typeof EVIDENCE_ATTRIBUTION_MODES)[number];

export const EVIDENCE_LINK_TYPES = [
  'supports',
  'contradicts',
  'clarifies',
  'duplicates',
  'follows_from',
  'related_to',
] as const;
export type EvidenceLinkType = (typeof EVIDENCE_LINK_TYPES)[number];

export const captureEvidenceRequestSchema = z.object({
  evidenceType: z.string().trim().min(1, 'An evidence type is required').max(100),
  title: z.string().trim().min(1, 'A title is required').max(300),
  content: z.string().trim().min(1, 'Content is required').max(20000),
  language: z.string().trim().max(50).optional(),
  sessionOffsetSeconds: z.number().int().min(0).optional(),
  sourceParticipantId: z.string().uuid().optional(),
  attributionMode: z.enum(EVIDENCE_ATTRIBUTION_MODES),
  identityVisibility: z.enum(PARTICIPANT_IDENTITY_VISIBILITIES).optional(),
  tags: z.array(z.string().trim().min(1).max(60)).max(20).optional(),
  /** `true` for the quick-capture path — submits immediately rather than saving a draft. */
  submitImmediately: z.boolean().optional(),
  /**
   * Client-generated idempotency key for the offline contribution queue
   * (low-connectivity Level 3): a queued capture retried after reconnect
   * may race a response that actually landed. Sending the same key on
   * retry returns the original evidence instead of creating a duplicate.
   * Omit for an ordinary capture that has no queue behind it.
   */
  clientRequestId: z.string().uuid().optional(),
});
export type CaptureEvidenceRequest = z.infer<typeof captureEvidenceRequestSchema>;

export const updateEvidenceDraftRequestSchema = z.object({
  evidenceType: z.string().trim().min(1).max(100).optional(),
  title: z.string().trim().min(1).max(300).optional(),
  content: z.string().trim().min(1).max(20000).optional(),
  language: z.string().trim().max(50).nullable().optional(),
  sessionOffsetSeconds: z.number().int().min(0).nullable().optional(),
  sourceParticipantId: z.string().uuid().nullable().optional(),
  attributionMode: z.enum(EVIDENCE_ATTRIBUTION_MODES).optional(),
  identityVisibility: z.enum(PARTICIPANT_IDENTITY_VISIBILITIES).optional(),
  tags: z.array(z.string().trim().min(1).max(60)).max(20).optional(),
  expectedVersion: z.number().int().positive(),
});
export type UpdateEvidenceDraftRequest = z.infer<typeof updateEvidenceDraftRequestSchema>;

export const evidenceTransitionRequestSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('submit'), expectedVersion: z.number().int().positive() }),
  z.object({
    action: z.literal('withdraw'),
    reason: z.string().trim().max(2000).optional(),
    expectedVersion: z.number().int().positive(),
  }),
]);
export type EvidenceTransitionRequest = z.infer<typeof evidenceTransitionRequestSchema>;

export const createEvidenceLinkRequestSchema = z.object({
  linkType: z.enum(EVIDENCE_LINK_TYPES),
  toEvidenceId: z.string().uuid('A valid evidence id is required'),
  note: z.string().trim().max(1000).optional(),
});
export type CreateEvidenceLinkRequest = z.infer<typeof createEvidenceLinkRequestSchema>;

// ─── Evidence review and validation (BUILD_ROADMAP.md Milestone 6) ─────────────

export const EVIDENCE_CORRECTION_TYPES = [
  'clerical',
  'participant_clarification',
  'facilitator_interpretation',
  'substantive',
] as const;
export type EvidenceCorrectionType = (typeof EVIDENCE_CORRECTION_TYPES)[number];

export const REVIEW_ASSIGNMENT_STATUSES = [
  'assigned',
  'in_progress',
  'completed',
  'cancelled',
  'reassigned',
] as const;
export type ReviewAssignmentStatus = (typeof REVIEW_ASSIGNMENT_STATUSES)[number];

export const CLARIFICATION_STATUSES = ['open', 'answered', 'withdrawn', 'closed'] as const;
export type ClarificationStatus = (typeof CLARIFICATION_STATUSES)[number];

/**
 * A reviewer moving evidence through the review lifecycle itself — begin,
 * resume, validate, reject. Kept separate from
 * `evidenceTransitionRequestSchema` (submit/withdraw) because those are
 * available to whoever captured the evidence, while these require an
 * active `ReviewAssignment` — a distinct authorisation boundary the API
 * layer enforces before this schema is even reached.
 *
 * There is no `mark_needs_clarification` action here: that transition is
 * never taken on its own — it is always paired with opening a
 * `Clarification` (what is the reviewer asking?), so it is reached through
 * `POST .../clarifications` (`requestClarificationRequestSchema`) instead,
 * which moves both aggregates in one transaction. Likewise the common path
 * back from `needs_clarification` is reached through
 * `POST .../clarifications/:id/close`, once a clarification has been
 * answered. `resume_review` remains here only as the escape hatch for the
 * less common case — the reviewer's question was withdrawn, not answered —
 * where no `Clarification` closure exists to pair with.
 */
export const evidenceReviewActionRequestSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('begin_review'), expectedVersion: z.number().int().positive() }),
  z.object({
    action: z.literal('resume_review'),
    expectedVersion: z.number().int().positive(),
  }),
  z.object({
    action: z.literal('validate'),
    reason: z.string().trim().max(2000).optional(),
    expectedVersion: z.number().int().positive(),
  }),
  z.object({
    action: z.literal('reject'),
    reason: z.string().trim().min(1, 'A rejection reason is required').max(2000),
    expectedVersion: z.number().int().positive(),
  }),
]);
export type EvidenceReviewActionRequest = z.infer<typeof evidenceReviewActionRequestSchema>;

export const correctEvidenceRequestSchema = z.object({
  correctionType: z.enum(EVIDENCE_CORRECTION_TYPES),
  reason: z.string().trim().min(1, 'A correction reason is required').max(2000),
  evidenceType: z.string().trim().min(1).max(100).optional(),
  title: z.string().trim().min(1).max(300).optional(),
  content: z.string().trim().min(1).max(20000).optional(),
  language: z.string().trim().max(50).nullable().optional(),
  sessionOffsetSeconds: z.number().int().min(0).nullable().optional(),
  sourceParticipantId: z.string().uuid().nullable().optional(),
  attributionMode: z.enum(EVIDENCE_ATTRIBUTION_MODES).optional(),
  identityVisibility: z.enum(PARTICIPANT_IDENTITY_VISIBILITIES).optional(),
  tags: z.array(z.string().trim().min(1).max(60)).max(20).optional(),
  expectedVersion: z.number().int().positive(),
});
export type CorrectEvidenceRequest = z.infer<typeof correctEvidenceRequestSchema>;

export const assignReviewerRequestSchema = z.object({
  reviewerUserId: z.string().uuid('A valid reviewer user id is required'),
});
export type AssignReviewerRequest = z.infer<typeof assignReviewerRequestSchema>;

export const reassignReviewerRequestSchema = z.object({
  reviewerUserId: z.string().uuid('A valid reviewer user id is required'),
  reason: z.string().trim().max(2000).optional(),
});
export type ReassignReviewerRequest = z.infer<typeof reassignReviewerRequestSchema>;

export const cancelReviewAssignmentRequestSchema = z.object({
  reason: z.string().trim().max(2000).optional(),
});
export type CancelReviewAssignmentRequest = z.infer<typeof cancelReviewAssignmentRequestSchema>;

export const requestClarificationRequestSchema = z.object({
  question: z.string().trim().min(1, 'A question is required').max(2000),
});
export type RequestClarificationRequest = z.infer<typeof requestClarificationRequestSchema>;

export const respondToClarificationRequestSchema = z.object({
  response: z.string().trim().min(1, 'A response is required').max(4000),
});
export type RespondToClarificationRequest = z.infer<typeof respondToClarificationRequestSchema>;

export const withdrawClarificationRequestSchema = z.object({
  reason: z.string().trim().max(2000).optional(),
});
export type WithdrawClarificationRequest = z.infer<typeof withdrawClarificationRequestSchema>;

// ─── Decisions, commitments and actions (BUILD_ROADMAP.md Milestone 7) ────────

export const DECISION_STATUSES = ['proposed', 'confirmed', 'superseded', 'reversed'] as const;
export type DecisionStatus = (typeof DECISION_STATUSES)[number];

export const COMMITMENT_STATUSES = [
  'proposed',
  'active',
  'fulfilled',
  'withdrawn',
  'superseded',
] as const;
export type CommitmentStatus = (typeof COMMITMENT_STATUSES)[number];

export const ACTION_ITEM_STATUSES = [
  'open',
  'in_progress',
  'blocked',
  'completed',
  'cancelled',
] as const;
export type ActionItemStatus = (typeof ACTION_ITEM_STATUSES)[number];

export const ACTION_ITEM_PRIORITIES = ['low', 'medium', 'high', 'urgent'] as const;
export type ActionItemPriority = (typeof ACTION_ITEM_PRIORITIES)[number];

export const OUTCOME_TYPES = ['decision', 'commitment', 'action_item'] as const;
export type OutcomeType = (typeof OUTCOME_TYPES)[number];

/**
 * How an outcome is justified. There are exactly two admissible bases — see
 * `packages/domain/src/outcome-support.ts`'s file header for why, and why
 * `institutional_synthesis` is required to state a rationale rather than
 * being a way to record an outcome with nothing behind it.
 */
export const OUTCOME_SUPPORT_BASES = ['validated_evidence', 'institutional_synthesis'] as const;
export type OutcomeSupportBasis = (typeof OUTCOME_SUPPORT_BASES)[number];

export const OUTCOME_CANDIDATE_JOB_STATUSES = ['pending', 'completed', 'failed'] as const;
export type OutcomeCandidateJobStatus = (typeof OUTCOME_CANDIDATE_JOB_STATUSES)[number];

/**
 * A candidate decision, commitment, or action suggested by the local model
 * from a session's evidence and transcripts — never persisted, never itself
 * an outcome. Accepting one means calling the matching `propose*`/`create*`
 * request below with these fields pre-filled; the human may edit anything
 * before that request is ever sent, and nothing here becomes institutional
 * record until they do.
 */
export interface OutcomeCandidateView {
  type: OutcomeType;
  title: string;
  description: string;
  /** Only meaningful for `commitment`/`action_item` — `null` when the source text does not say. */
  ownerDescription: string | null;
  /** Which evidence item most directly supports this candidate, if any. */
  sourceEvidenceId: string | null;
  model: string;
}

/**
 * Generation runs as a background job (CPU-bound local inference can take
 * longer than a proxy in front of this deployment holds a connection open)
 * — `POST .../outcome-candidates` returns a `jobId` immediately;
 * `GET .../outcome-candidates/:jobId` polls this until `status` is terminal.
 */
export interface OutcomeCandidateJobView {
  status: OutcomeCandidateJobStatus;
  candidates: OutcomeCandidateView[] | null;
  failureReason: string | null;
}

export const proposeDecisionRequestSchema = z.object({
  title: z.string().trim().min(1, 'A title is required').max(300),
  statement: z.string().trim().min(1, 'A decision statement is required').max(5000),
});
export type ProposeDecisionRequest = z.infer<typeof proposeDecisionRequestSchema>;

export const updateDecisionRequestSchema = z.object({
  title: z.string().trim().min(1).max(300).optional(),
  statement: z.string().trim().min(1).max(5000).optional(),
  expectedVersion: z.number().int().positive(),
});
export type UpdateDecisionRequest = z.infer<typeof updateDecisionRequestSchema>;

/**
 * There is no `propose` action here — proposing creates the decision, so it
 * is a `POST` to the collection rather than a transition. `supersede`
 * requires the id of the replacement: "superseded by nothing" is how a
 * decision quietly disappears from the record.
 */
export const decisionTransitionRequestSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('confirm'), expectedVersion: z.number().int().positive() }),
  z.object({
    action: z.literal('supersede'),
    supersededByDecisionId: z.string().uuid('A valid replacement decision id is required'),
    reason: z.string().trim().max(2000).optional(),
    expectedVersion: z.number().int().positive(),
  }),
  z.object({
    action: z.literal('reverse'),
    reason: z.string().trim().min(1, 'A reversal reason is required').max(2000),
    expectedVersion: z.number().int().positive(),
  }),
]);
export type DecisionTransitionRequest = z.infer<typeof decisionTransitionRequestSchema>;

/**
 * `ownerDescription` is required and `ownerUserId` is not: the owner of a
 * commitment is frequently a team or an agency rather than a Witness account
 * holder. See `packages/domain/src/commitment.ts`'s file header, including
 * why a session *participant* is never recorded as the owner.
 */
export const proposeCommitmentRequestSchema = z.object({
  title: z.string().trim().min(1, 'A title is required').max(300),
  description: z.string().trim().min(1, 'A description is required').max(5000),
  ownerDescription: z.string().trim().min(1, 'An owner is required').max(300),
  ownerUserId: z.string().uuid().optional(),
  dueDate: z.string().datetime({ offset: true }).optional(),
});
export type ProposeCommitmentRequest = z.infer<typeof proposeCommitmentRequestSchema>;

export const updateCommitmentRequestSchema = z.object({
  title: z.string().trim().min(1).max(300).optional(),
  description: z.string().trim().min(1).max(5000).optional(),
  ownerDescription: z.string().trim().min(1).max(300).optional(),
  ownerUserId: z.string().uuid().nullable().optional(),
  dueDate: z.string().datetime({ offset: true }).nullable().optional(),
  expectedVersion: z.number().int().positive(),
});
export type UpdateCommitmentRequest = z.infer<typeof updateCommitmentRequestSchema>;

export const commitmentTransitionRequestSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('activate'), expectedVersion: z.number().int().positive() }),
  z.object({
    action: z.literal('fulfil'),
    note: z.string().trim().max(2000).optional(),
    expectedVersion: z.number().int().positive(),
  }),
  z.object({
    action: z.literal('withdraw'),
    reason: z.string().trim().min(1, 'A withdrawal reason is required').max(2000),
    expectedVersion: z.number().int().positive(),
  }),
  z.object({
    action: z.literal('supersede'),
    supersededByCommitmentId: z.string().uuid('A valid replacement commitment id is required'),
    reason: z.string().trim().max(2000).optional(),
    expectedVersion: z.number().int().positive(),
  }),
]);
export type CommitmentTransitionRequest = z.infer<typeof commitmentTransitionRequestSchema>;

export const createActionItemRequestSchema = z.object({
  title: z.string().trim().min(1, 'A title is required').max(300),
  description: z.string().trim().min(1, 'A description is required').max(5000),
  ownerDescription: z.string().trim().min(1, 'An owner is required').max(300),
  ownerUserId: z.string().uuid().optional(),
  priority: z.enum(ACTION_ITEM_PRIORITIES).optional(),
  dueDate: z.string().datetime({ offset: true }).optional(),
});
export type CreateActionItemRequest = z.infer<typeof createActionItemRequestSchema>;

export const updateActionItemRequestSchema = z.object({
  title: z.string().trim().min(1).max(300).optional(),
  description: z.string().trim().min(1).max(5000).optional(),
  ownerDescription: z.string().trim().min(1).max(300).optional(),
  ownerUserId: z.string().uuid().nullable().optional(),
  priority: z.enum(ACTION_ITEM_PRIORITIES).optional(),
  dueDate: z.string().datetime({ offset: true }).nullable().optional(),
  expectedVersion: z.number().int().positive(),
});
export type UpdateActionItemRequest = z.infer<typeof updateActionItemRequestSchema>;

/**
 * `record_progress` deliberately does not change state — it is available
 * while an action is `in_progress` *or* `blocked`, because a blocked action
 * can still have its situation updated and requiring an unblock first would
 * lose the note. The server rejects a progress update carrying neither a
 * percentage nor a note.
 */
export const actionItemTransitionRequestSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('start'), expectedVersion: z.number().int().positive() }),
  z.object({
    action: z.literal('record_progress'),
    percentComplete: z.number().int().min(0).max(100).optional(),
    note: z.string().trim().max(2000).optional(),
    expectedVersion: z.number().int().positive(),
  }),
  z.object({
    action: z.literal('block'),
    reason: z.string().trim().min(1, 'A blocking reason is required').max(2000),
    expectedVersion: z.number().int().positive(),
  }),
  z.object({ action: z.literal('unblock'), expectedVersion: z.number().int().positive() }),
  z.object({
    action: z.literal('complete'),
    note: z.string().trim().max(2000).optional(),
    expectedVersion: z.number().int().positive(),
  }),
  z.object({
    action: z.literal('cancel'),
    reason: z.string().trim().min(1, 'A cancellation reason is required').max(2000),
    expectedVersion: z.number().int().positive(),
  }),
]);
export type ActionItemTransitionRequest = z.infer<typeof actionItemTransitionRequestSchema>;

/**
 * Attach a basis to an outcome. Discriminated on `basis` so the rationale
 * is structurally required for institutional synthesis rather than checked
 * after the fact — an outcome with neither evidence nor stated reasoning is
 * indistinguishable from one somebody made up.
 */
export const recordOutcomeSupportRequestSchema = z.discriminatedUnion('basis', [
  z.object({
    basis: z.literal('validated_evidence'),
    evidenceId: z.string().uuid('A valid evidence id is required'),
    note: z.string().trim().max(2000).optional(),
  }),
  z.object({
    basis: z.literal('institutional_synthesis'),
    rationale: z.string().trim().min(1, 'A rationale is required').max(4000),
  }),
]);
export type RecordOutcomeSupportRequest = z.infer<typeof recordOutcomeSupportRequestSchema>;

// ─── Session reporting and export (BUILD_ROADMAP.md Milestone 8) ─────────────

export const REPORT_STATUSES = [
  'draft',
  'under_review',
  'approved',
  'published_internally',
  'exported',
] as const;
export type ReportStatus = (typeof REPORT_STATUSES)[number];

/**
 * Which audience a report is written for. This selects which consent category
 * every included record must satisfy, so an internal report and an external
 * one are different documents even when their narrative is identical.
 */
export const REPORT_AUDIENCES = ['internal', 'external', 'public'] as const;
export type ReportAudience = (typeof REPORT_AUDIENCES)[number];

export const REPORT_SOURCE_TYPES = [
  'evidence',
  'decision',
  'commitment',
  'action_item',
  'transcript',
  'session_summary',
] as const;
export type ReportSourceType = (typeof REPORT_SOURCE_TYPES)[number];

/** How evidence may be attributed in a report once redacted. Never a real name. */
export const REPORT_ATTRIBUTION_LABELS = [
  'named_participant',
  'pseudonymous_participant',
  'anonymous_participant',
  'facilitator_observation',
  'institutional_source',
  'unattributed',
] as const;
export type ReportAttributionLabel = (typeof REPORT_ATTRIBUTION_LABELS)[number];

/** Export formats. PDF is deliberately not here — see the Milestone 8 PR. */
export const REPORT_EXPORT_FORMATS = ['html', 'markdown', 'json', 'csv'] as const;
export type ReportExportFormat = (typeof REPORT_EXPORT_FORMATS)[number];

export const createReportRequestSchema = z.object({
  title: z.string().trim().min(1, 'A title is required').max(300),
  purpose: z.string().trim().max(20000).optional(),
  audience: z.enum(REPORT_AUDIENCES).optional(),
  /**
   * Draw in everything eligible in the session at creation. Default true: a
   * report that starts empty invites an author to write a narrative first and
   * attach sources afterwards, which is the wrong way round.
   */
  includeEligibleSources: z.boolean().optional(),
});
export type CreateReportRequest = z.infer<typeof createReportRequestSchema>;

export const updateReportRequestSchema = z.object({
  title: z.string().trim().min(1).max(300).optional(),
  purpose: z.string().trim().max(20000).nullable().optional(),
  audience: z.enum(REPORT_AUDIENCES).optional(),
  facilitatorSynthesis: z.string().trim().max(20000).nullable().optional(),
  unresolvedQuestions: z.string().trim().max(20000).nullable().optional(),
  recommendations: z.string().trim().max(20000).nullable().optional(),
  expectedVersion: z.number().int().positive(),
});
export type UpdateReportRequest = z.infer<typeof updateReportRequestSchema>;

/**
 * `request_changes` carries a required reason: "changes requested" with no
 * statement of what changes is not review, it is delay. `revise` produces a
 * new report at the next revision rather than editing the approved one.
 */
export const reportTransitionRequestSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('submit'), expectedVersion: z.number().int().positive() }),
  z.object({
    action: z.literal('request_changes'),
    reason: z.string().trim().min(1, 'A reason is required').max(2000),
    expectedVersion: z.number().int().positive(),
  }),
  z.object({ action: z.literal('approve'), expectedVersion: z.number().int().positive() }),
  z.object({ action: z.literal('publish'), expectedVersion: z.number().int().positive() }),
  z.object({
    action: z.literal('revise'),
    reason: z.string().trim().min(1, 'A revision reason is required').max(2000),
    expectedVersion: z.number().int().positive(),
  }),
]);
export type ReportTransitionRequest = z.infer<typeof reportTransitionRequestSchema>;

export const includeReportSourceRequestSchema = z.object({
  sourceType: z.enum(REPORT_SOURCE_TYPES),
  sourceId: z.string().uuid('A valid record id is required'),
});
export type IncludeReportSourceRequest = z.infer<typeof includeReportSourceRequestSchema>;

// ─── Responses ───────────────────────────────────────────────────────────────

export interface ActorView {
  id: string;
  kind: ActorKind;
  displayName: string;
  attribution: ActorAttribution;
}

export interface ProvenanceView {
  source: {
    id: string;
    kind: SourceKind;
    label: string;
    occurredAt: string;
  };
  capturedBy: ActorView;
  capturedAt: string;
  /** Absent until the consent service exists (Phase 3). */
  consentGrantId: string | null;
}

export interface AuditEventView {
  id: string;
  action: string;
  actor: ActorView;
  occurredAt: string;
  hash: string;
  previousHash: string | null;
  metadata: Record<string, string>;
}

export interface RecordSummary {
  id: string;
  /** The workspace that owns this record. A record is never visible outside it. */
  workspaceId: string;
  title: string;
  reviewState: ReviewState;
  isInstitutionalRecord: boolean;
  sourceLabel: string;
  capturedAt: string;
  updatedAt: string;
}

export interface RecordDetail extends RecordSummary {
  body: string;
  provenance: ProvenanceView;
  auditTrail: AuditEventView[];
  /** Server-computed, so a client never has to reimplement the state machine. */
  permittedActions: string[];
  /** Whether the audit chain for this record verifies right now. */
  auditChainValid: boolean;
}

export interface OrganisationSummary {
  id: string;
  name: string;
  profile: string;
  createdAt: string;
}

/**
 * Bytes as decimal strings, not `number` — Prisma reads `storageQuotaBytes`
 * and the aggregated usage sum as `bigint`, and a `bigint` does not survive
 * `JSON.stringify` at all (it throws). Values in Flight 1's actual range
 * (gigabytes) fit safely in a JS number, but the wire type stays honest
 * about carrying a bigint rather than silently narrowing it.
 */
export const STORAGE_QUOTA_SOURCES = [
  'ADMIN_OVERRIDE',
  'RESOURCE_PROFILE',
  'FALLBACK_DEFAULT',
] as const;
export type StorageQuotaSource = (typeof STORAGE_QUOTA_SOURCES)[number];

export interface OrganisationStorageUsage {
  readonly reservedBytes: string;
  usedBytes: string;
  /** Allocated. */
  quotaBytes: string;
  availableBytes: string;
  percentageUsed: number;
  /** Where the allocation figure came from -- see StorageQuotaService's own doc comment. */
  source: StorageQuotaSource;
  measuredAt: string;
  /** The highest 70/85/95/100 threshold `percentageUsed` has reached, or `null`. */
  thresholdCrossed: 70 | 85 | 95 | 100 | null;
}

/**
 * Per-organisation usage metering — server-derived counts only, never a
 * client assertion, and never participant/evidence content, only counts of
 * it. Not billing: no rate, no currency.
 */
export interface OrganisationUsage {
  storageBytes: string;
  storageQuotaBytes: string;
  userCount: number;
  participantCount: number;
  programCount: number;
  sessionCount: number;
  transcriptionJobCount: number;
  transcriptionFailedCount: number;
  aiProcessingJobCount: number;
  summaryFailedCount: number;
  reviewsCompletedCount: number;
  reportsPublishedCount: number;
  exportCount: number;
  /**
   * Median hours between a session's `closedAt` and a report of that
   * session's `publishedAt`, across every (session, published report) pair
   * this organisation has — `null` when there are none yet, never `0`, so an
   * organisation with no completed cycle is never misread as an
   * instantaneous one.
   */
  medianSessionCloseToPublishHours: number | null;
}

export const updateStorageQuotaRequestSchema = z.object({
  /** `null` clears the override, reverting to the plan's live resource-profile default. */
  quotaBytes: z
    .union([
      z.coerce.number().int().positive('A storage quota must be a positive number of bytes'),
      z.null(),
    ])
    .optional()
    .transform((value) => value ?? null),
});
export type UpdateStorageQuotaRequest = z.infer<typeof updateStorageQuotaRequestSchema>;

export const WORKSPACE_STATUSES = [
  'draft',
  'recruiting',
  'active',
  'review',
  'closed',
  'archived',
] as const;
export type WorkspaceStatus = (typeof WORKSPACE_STATUSES)[number];

export interface WorkspaceSummary {
  id: string;
  name: string;
  organisationId: string;
  description: string | null;
  status: WorkspaceStatus;
  createdAt: string;
  updatedAt: string;
  /** Optimistic-concurrency counter; required by workspaceTransitionRequestSchema's expectedVersion. */
  version: number;
}

/**
 * Mirrors `sessionTransitionRequestSchema`: every workspace lifecycle move
 * is a named action here, one endpoint, one place the rules live.
 * `reopen` (closed -> active) is the only edge that requires a reason — see
 * packages/domain/src/workspace.ts's `reopenWorkspace`.
 */
export const workspaceTransitionRequestSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('recruit'), expectedVersion: z.number().int().positive() }),
  z.object({ action: z.literal('activate'), expectedVersion: z.number().int().positive() }),
  z.object({ action: z.literal('review'), expectedVersion: z.number().int().positive() }),
  z.object({ action: z.literal('close'), expectedVersion: z.number().int().positive() }),
  z.object({ action: z.literal('archive'), expectedVersion: z.number().int().positive() }),
  z.object({
    action: z.literal('reopen'),
    reason: z.string().trim().min(1, 'A reason is required').max(2000),
    expectedVersion: z.number().int().positive(),
  }),
]);
export type WorkspaceTransitionRequest = z.infer<typeof workspaceTransitionRequestSchema>;

export interface UserSummary {
  id: string;
  /** `null` once its owner has removed it from the account. The same everywhere below. */
  email: string | null;
  displayName: string;
  accountState: AccountState;
  createdAt: string;
  updatedAt: string;
}

export interface OrganisationMembershipView {
  id: string;
  organisationId: string;
  userId: string;
  userEmail: string | null;
  userDisplayName: string;
  userBio: string | null;
  state: MembershipState;
  /** Permitted next actions, server-computed — same reasoning as `RecordDetail.permittedActions`. */
  permittedActions: MembershipAction['action'][];
  createdAt: string;
  updatedAt: string;
}

/**
 * What one member answers for on the organisation's behalf, as it is now.
 * Advisory: everything is judged again when the membership is ended. Shown before
 * ending their membership, which cancels the invitations, stops the links that
 * do not keep working, and leaves the sessions for someone else to be given.
 */
export interface OffboardingReview {
  membershipId: string;
  state: MembershipState;
  pendingInvitations: {
    kind: 'workspace' | 'organisation';
    /** The invitation for a workspace one, the invited account for an organisation one. */
    id: string;
    invitedEmail: string;
    role: WitnessRole;
    workspaceId: string | null;
    workspaceName: string | null;
  }[];
  joinLinks: {
    id: string;
    sessionId: string;
    sessionTitle: string;
    workspaceId: string;
    workspaceName: string;
    /**
     * `usable`: someone else answers for it. `paused`: refused until a
     * suspension is lifted. `withdrawn`: revoked when the membership ends.
     */
    outcome: 'usable' | 'paused' | 'withdrawn';
  }[];
  sessionsNeedingFacilitator: {
    id: string;
    title: string;
    status: 'draft' | 'scheduled' | 'open';
    startAt: string | null;
    /** Send back as `expectedVersion` when giving the session to someone else. */
    version: number;
    workspaceId: string;
    workspaceName: string;
  }[];
  /** How many of their own participant capture links would stop working. */
  captureLinks: number;
}

/**
 * The result of `POST /api/v1/organisations/:organisationId/users` — a new
 * account, already a member of that organisation and already carrying the
 * given role. The account is `invited` until the person signs in through the
 * identity provider with this exact (verified) email address, same as an
 * account created through `pnpm invite`.
 */
export interface OrganisationInvitationView {
  userId: string;
  email: string | null;
  displayName: string;
  accountState: AccountState;
  organisationId: string;
  membershipId: string;
  role: WitnessRole;
  createdAt: string;
  notificationStatus: 'pending' | 'sent' | 'failed';
  /** Who answers for the invitation, or `null` if that was never recorded. */
  responsibleDisplayName: string | null;
  /** Their account is in use, but this invitation gives nothing until a later sign-in takes it up. */
  onHold: boolean;
  /** Nobody is recorded as responsible, so it admits no one until an administrator is. */
  awaitingRatification: boolean;
}

export interface WorkspaceMembershipView {
  id: string;
  workspaceId: string;
  userId: string;
  userEmail: string | null;
  userDisplayName: string;
  userBio: string | null;
  /**
   * How this person describes themselves here: their own words, not verified and
   * not authority. `null` if they said nothing, or are not `current`.
   */
  profile: WorkspaceProfileListingView | null;
  /**
   * Server-computed: an active member who can use this workspace right now. False
   * once suspended, revoked or expired here, or barred by the organisation or account.
   */
  current: boolean;
  state: MembershipState;
  /** When access ends, or `null` if open-ended. */
  expiresAt: string | null;
  /** Server-computed: the end date has passed, so the membership no longer grants anything. */
  expired: boolean;
  /**
   * An internal member whose membership of the workspace's organisation has
   * ended or is suspended, so this membership gives no access whatever `state` says.
   */
  organisationAccessEnded: boolean;
  permittedActions: MembershipAction['action'][];
  createdAt: string;
  updatedAt: string;
}

/** The static role catalog — same for every organisation and workspace. */
export interface RoleDefinition {
  role: WitnessRole;
  /** Plain-language name, for an administrator who should never have to read a role identifier. */
  label: string;
  description: string;
  permittedActions: string[];
}

/**
 * A member's current role assignment in one organisation or workspace, or
 * the absence of one — `role: null` means the member has no assignment yet,
 * a normal and expected state rather than an error (BUILD_ROADMAP.md
 * Milestone 1.2: role assignment never happens implicitly).
 */
export interface RoleAssignmentView {
  membershipId: string;
  userId: string;
  userEmail: string | null;
  userDisplayName: string;
  role: WitnessRole | null;
  roleLabel: string | null;
  permittedActions: string[];
  updatedAt: string | null;
}

/**
 * Administrator-facing view of a workspace invitation (ADR-0028) — the
 * roster row PART 10 of the originating request asks for. Never carries the
 * raw token; only `tokenHash`-derived state (status, timestamps) is exposed.
 */
export interface WorkspaceInvitationView {
  id: string;
  workspaceId: string;
  invitedEmail: string;
  invitedName: string | null;
  inviterDisplayName: string;
  /** The administrator who answers for it instead of the inviter, if one took it over. */
  takenOverByDisplayName: string | null;
  role: WitnessRole;
  affiliationType: AffiliationType;
  affiliationLabel: string | null;
  status: WorkspaceInvitationStatus;
  createdAt: string;
  expiresAt: string;
  acceptedAt: string | null;
  declinedAt: string | null;
  revokedAt: string | null;
  resendCount: number;
  deliveryStatus: 'pending' | 'sent' | 'failed';
}

/**
 * What an invitee sees at the invitation link, before signing in or
 * accepting (PART 7 of the originating request: full context up front,
 * never "authenticate first, discover later what you accepted"). Reachable
 * without authentication — token possession alone is enough to view this,
 * though never enough to accept (see `acceptWorkspaceInvitationRequestSchema`
 * usage in the API, which additionally requires a signed-in, email-matched
 * session).
 */
export interface WorkspaceInvitationContextView {
  organisationName: string;
  workspaceName: string;
  workspaceDescription: string | null;
  inviterDisplayName: string;
  invitedEmail: string;
  role: WitnessRole;
  roleLabel: string;
  affiliationType: AffiliationType;
  affiliationLabel: string | null;
  message: string | null;
  status: WorkspaceInvitationStatus;
  expiresAt: string;
}

/**
 * An organisation or workspace the signed-in user belongs to, together with
 * the role they hold there — `null` when their membership carries no role
 * assignment yet (Milestone 1.2: role assignment never happens implicitly,
 * so a membership predates its role assignment more often than not). This
 * is a display convenience for the current-context UI (Milestone 1.4,
 * Authorisation hardening); it is never itself an authorisation decision —
 * the server-side `PolicyEnforcementService` re-derives the same answer
 * independently on every request.
 */
export interface CurrentUserOrganisationView extends OrganisationSummary {
  role: WitnessRole | null;
}

/**
 * One operating context the signed-in person may switch into. Web and mobile
 * clients build their workspace switcher from this list and nothing else.
 *
 * It is a description, not a credential: a client chooses a workspace by
 * calling that workspace's own routes, and the server re-derives membership and
 * role on every one of those requests.
 */
export interface CurrentUserWorkspaceView extends WorkspaceSummary {
  role: WitnessRole | null;
  /** This person's own private workspace, which belongs to no institution (ADR-0036). */
  personal: boolean;
  /** The host organisation's name, present even when the person is not a member of it. */
  organisationName: string;
  /** How this person is represented here, when they joined as an external collaborator. */
  affiliationType: AffiliationType | null;
  affiliationLabel: string | null;
  /** When this person's own access ends, or `null` if it is open-ended. */
  accessExpiresAt: string | null;
}

/**
 * The signed-in user, as returned by `GET /api/v1/me`. Only organisations and
 * workspaces the user actually belongs to are listed — never the full
 * catalog — so a client that renders this response directly cannot
 * accidentally show access the user does not have.
 */
export interface CurrentUserView {
  /** Server-computed platform capability; omission means no operator navigation. */
  operatorAccess?: boolean;
  id: string;
  displayName: string;
  /**
   * Whether the sign-in in use may open what is private to the account. If it
   * may not, either another one may, or the owner has yet to set one up, or
   * this is the one and has no verified address separate from work now, or
   * the one there was got lost in a restoration and that awaits a review.
   */
  personalAccess:
    | 'open'
    | 'use_personal_sign_in'
    | 'set_up_personal_sign_in'
    | 'verify_personal_address'
    | 'personal_sign_in_lost';
  /** Where Witness writes to them. For a work sign-in beside a personal one, its own address. */
  email: string;
  /** Every address this sign-in may answer for. An invitation to any of them is for them. */
  addresses: string[];
  bio: string | null;
  accountState: AccountState;
  organisations: CurrentUserOrganisationView[];
  workspaces: CurrentUserWorkspaceView[];
}

export interface CoDesignSessionSummary {
  id: string;
  organisationId: string;
  workspaceId: string;
  title: string;
  sessionType: string;
  deliveryMode: SessionDeliveryMode;
  status: SessionStatus;
  startAt: string | null;
  endAt: string | null;
  primaryFacilitatorId: string;
  updatedAt: string;
}

export interface CoDesignSessionDetail extends CoDesignSessionSummary {
  purpose: string;
  description: string | null;
  location: string | null;
  timezone: string | null;
  supportedLanguages: string[];
  culturalProtocolNotes: string | null;
  participantVisibility: SessionParticipantVisibility;
  consentConfigurationState: SessionConsentConfigurationState;
  createdAt: string;
  openedAt: string | null;
  closedAt: string | null;
  archivedAt: string | null;
  /** Optimistic-concurrency counter — send back as `expectedVersion` on the next write. */
  version: number;
  /** Server-computed, so a client never has to reimplement the lifecycle state machine. */
  permittedTransitions: SessionStatus[];
  /** Whether the session currently accepts evidence capture — derived from `status`, not stored. */
  canCaptureEvidence: boolean;
}

export interface SessionLifecycleEventView {
  id: string;
  action: string;
  actor: ActorView;
  occurredAt: string;
  metadata: Record<string, string>;
}

/**
 * Privacy-safe by construction: this shape has no `linkedUserId` and no
 * `facilitatorNotes` field at all — not merely `null` when hidden, but
 * structurally absent, so a server-side mistake cannot leak either through
 * this type. `displayName`/`preferredName`/`pronouns`/`affiliation` carry
 * whatever value the server decided the caller may see — already redacted
 * to a generic placeholder server-side when `identityVisibility` is
 * `facilitators_only` and the caller does not hold
 * `participant:manage_restricted` (`participants.service.ts`).
 */
export interface SessionParticipantSummary {
  id: string;
  sessionId: string;
  displayName: string;
  preferredName: string | null;
  pronouns: string | null;
  affiliation: string | null;
  participantType: string;
  participationMode: ParticipationMode;
  identityMode: ParticipantIdentityMode;
  identityVisibility: ParticipantIdentityVisibility;
  invitationStatus: ParticipantInvitationStatus;
  attendanceStatus: ParticipantAttendanceStatus;
  consentStatusSummary: ParticipantConsentStatusSummary;
  withdrawn: boolean;
  updatedAt: string;
}

export interface SessionParticipantDetail extends SessionParticipantSummary {
  organisationId: string;
  workspaceId: string;
  languagePreference: string | null;
  accessibilityRequirements: string | null;
  createdAt: string;
  withdrawnAt: string | null;
  /** Optimistic-concurrency counter — send back as `expectedVersion` on the next write. */
  version: number;
  permittedInvitationTransitions: ParticipantInvitationStatus[];
  permittedAttendanceTransitions: ParticipantAttendanceStatus[];
  /**
   * Present only for a caller holding `participant:manage_restricted`, or
   * when `identityMode` is `named` and `identityVisibility` does not keep
   * the identity to facilitators. Absent — not
   * `null` — for every other caller, so its absence from the wire response
   * is visible in a network inspector, not just in application logic.
   */
  linkedUserId?: string | null;
  /** Present only for a caller holding `participant:manage_restricted`. */
  facilitatorNotes?: string | null;
}

export interface ConsentTemplateCategoryView {
  category: string;
  required: boolean;
}

export interface ConsentTemplateSummary {
  id: string;
  familyId: string;
  organisationId: string;
  workspaceId: string | null;
  name: string;
  version: number;
  status: ConsentTemplateStatus;
  updatedAt: string;
}

export interface ConsentTemplateDetail extends ConsentTemplateSummary {
  purpose: string;
  description: string | null;
  plainLanguageSummary: string;
  supportedLanguages: string[];
  categories: ConsentTemplateCategoryView[];
  validFrom: string | null;
  validUntil: string | null;
  createdAt: string;
  /** Optimistic-concurrency counter — send back as `expectedRevision` on the next lifecycle action. */
  revision: number;
  /** Server-computed, so a client never has to reimplement the lifecycle state machine. */
  permittedActions: ConsentTemplateAction['action'][];
}

export interface SessionConsentConfigurationView {
  id: string;
  organisationId: string;
  workspaceId: string;
  sessionId: string;
  consentTemplateId: string;
  templateVersion: number;
  requiredCategories: string[];
  optionalCategories: string[];
  facilitatorInstructions: string | null;
  participantIntroduction: string | null;
  effectiveDate: string;
  status: SessionConsentConfigurationStatus;
  createdAt: string;
  updatedAt: string;
  /** Optimistic-concurrency counter — send back as `expectedVersion` on reconfigure. */
  version: number;
}

export interface ConsentCategoryDecisionView {
  category: string;
  granted: boolean;
}

/**
 * Privacy-safe general view — no `categoryDecisions`, no `withdrawalReason`.
 * A caller without `participant_consent:manage_restricted` only ever
 * receives this shape; the detail extension below is structurally absent
 * from the response, not merely redacted, the same convention
 * `SessionParticipantSummary` established.
 */
export interface ParticipantConsentRecordSummary {
  id: string;
  sessionId: string;
  participantId: string;
  consentTemplateId: string;
  templateVersion: number;
  status: ParticipantConsentRecordStatus;
  capturedAt: string;
  updatedAt: string;
}

export interface ParticipantConsentRecordDetail extends ParticipantConsentRecordSummary {
  organisationId: string;
  workspaceId: string;
  captureMethod: string;
  language: string | null;
  expiresAt: string | null;
  amendsRecordId: string | null;
  supersededByRecordId: string | null;
  withdrawnAt: string | null;
  acknowledgementReference: string | null;
  /** Optimistic-concurrency counter — send back as `expectedVersion` on withdraw. */
  version: number;
  /**
   * The category-by-category grant/refusal breakdown — "detailed category
   * decisions require explicit permission" (BUILD_ROADMAP.md Milestone 4).
   * Present only for a caller holding `participant_consent:manage_restricted`;
   * omitted, not `null`, for every other caller, the same convention
   * `withdrawalReason` and `SessionParticipantDetail.facilitatorNotes` use.
   */
  categoryDecisions?: ConsentCategoryDecisionView[];
  /** Present only for a caller holding `participant_consent:manage_restricted`. */
  withdrawalReason?: string | null;
}

export interface ConsentDashboardParticipantView {
  participantId: string;
  displayName: string;
  status: ParticipantConsentStatusSummary;
  updatedAt: string | null;
  /**
   * The active record's per-category decisions — omitted unless the caller
   * holds `participant_consent:manage_restricted`, the same gate
   * `ParticipantConsentRecordDetail.categoryDecisions` uses. Absent (not an
   * empty array) both when the caller lacks that permission and when there
   * is no active record to report decisions for.
   */
  categoryDecisions?: ConsentCategoryDecisionView[];
}

/** The view backing the facilitator dashboard's per-session consent overview. */
export interface ConsentFacilitatorDashboardView {
  sessionId: string;
  configuration: SessionConsentConfigurationView | null;
  participants: ConsentDashboardParticipantView[];
  /**
   * Whether the caller holds `participant_consent:manage_restricted` and
   * would therefore see `categoryDecisions` on a participant that has one —
   * told explicitly rather than left for the UI to infer from whether any
   * given participant happens to have an active record, since "no active
   * record" and "lacks permission" both leave `categoryDecisions` absent.
   */
  canSeeCategoryDecisions: boolean;
}

/**
 * Privacy-safe general view. `sourceParticipantId` is present only when
 * `attributionMode` is `attributed` — for every other mode it is
 * structurally absent, not merely redacted, the same "absent means absent"
 * convention `SessionParticipantSummary`/`ParticipantConsentRecordSummary`
 * established. `withdrawalReason` and `consentBasis` are restricted; see
 * `EvidenceDetail` below.
 */
export interface EvidenceSummary {
  id: string;
  sessionId: string;
  evidenceType: string;
  title: string;
  attributionMode: EvidenceAttributionMode;
  identityVisibility: ParticipantIdentityVisibility;
  reviewStatus: EvidenceReviewStatus;
  verificationStatus: EvidenceVerificationStatus;
  tags: string[];
  capturedAt: string;
  updatedAt: string;
  withdrawn: boolean;
  /** Present only when `attributionMode` is `attributed`. */
  sourceParticipantId?: string;
  /** Absent when no file has been attached to this evidence yet. */
  attachmentKind?: EvidenceAttachmentKind;
  /** Absent when the attachment has no transcript (not audio, or never requested). */
  transcriptStatus?: TranscriptStatus;
}

export interface EvidenceDetail extends EvidenceSummary {
  organisationId: string;
  workspaceId: string;
  content: string;
  language: string | null;
  sessionOffsetSeconds: number | null;
  supersededByEvidenceId: string | null;
  withdrawnAt: string | null;
  createdAt: string;
  /** Optimistic-concurrency counter — send back as `expectedVersion` on the next write. */
  version: number;
  /** Server-computed, so a client never has to reimplement the lifecycle state machine. */
  permittedActions: EvidenceTransitionRequest['action'][];
  /**
   * Server-computed review actions the evidence's own state allows.
   *
   * State-derived only: this does NOT encode whether the current caller
   * holds the active `ReviewAssignment`, so a non-assigned caller may see
   * an action here that the API then refuses. The server re-checks
   * ownership on every review write — see `EvidenceReviewService`.
   */
  permittedReviewActions: EvidenceReviewActionRequest['action'][];
  canEdit: boolean;
  canCorrect: boolean;
  /**
   * The consent categories checked and allowed at capture time. Present
   * only for a caller holding `evidence:manage_restricted`.
   */
  consentBasis?: string[];
  /** Present only for a caller holding `evidence:manage_restricted`. */
  withdrawalReason?: string | null;
  /** The reviewer's stated reason for the most recent validate/reject decision. */
  reviewDecisionReason: string | null;
  /** `null` when no file has been attached to this evidence yet. */
  attachment: EvidenceAttachmentView | null;
  /** `null` until a transcription has been requested for this evidence's attachment. */
  transcript: TranscriptView | null;
}

export const TRANSCRIPT_STATUSES = ['pending', 'processing', 'completed', 'failed'] as const;
export type TranscriptStatus = (typeof TRANSCRIPT_STATUSES)[number];

export interface TranscriptSegmentView {
  text: string;
  startMs: number | null;
  endMs: number | null;
}

/**
 * `generatedText` is what the local model produced and is never overwritten;
 * `editedText` is a human correction, kept separately. `effectiveText` (the
 * server-computed convenience the rest of the product should read) is
 * `editedText` when present, `generatedText` otherwise — see
 * `packages/domain/src/transcript.ts`'s `effectiveTranscriptText`.
 */
export interface TranscriptView {
  id: string;
  evidenceId: string;
  attachmentId: string;
  status: TranscriptStatus;
  generatedText: string | null;
  editedText: string | null;
  effectiveText: string | null;
  segments: TranscriptSegmentView[];
  model: string | null;
  language: string | null;
  confirmed: boolean;
  failureReason: string | null;
  createdAt: string;
  updatedAt: string;
  version: number;
}

export const SUMMARY_STATUSES = ['pending', 'processing', 'completed', 'failed'] as const;
export type SummaryStatus = (typeof SUMMARY_STATUSES)[number];

/**
 * An AI-drafted summary of one co-design session's confirmed content.
 * `sourceEvidenceIds` is the citation list — which evidence fed the
 * summary, for the "inspect provenance" requirement every generated-content
 * view in this product carries.
 */
export interface SessionSummaryView {
  id: string;
  sessionId: string;
  status: SummaryStatus;
  sourceEvidenceIds: string[];
  generatedText: string | null;
  editedText: string | null;
  effectiveText: string | null;
  model: string | null;
  confirmed: boolean;
  failureReason: string | null;
  createdAt: string;
  updatedAt: string;
  version: number;
}

export const editTranscriptRequestSchema = z.object({
  editedText: z.string().trim().min(1, 'A transcript must not be empty').max(200_000),
  expectedVersion: z.number().int().min(1),
});
export type EditTranscriptRequest = z.infer<typeof editTranscriptRequestSchema>;

export const transcriptVersionRequestSchema = z.object({
  expectedVersion: z.number().int().min(1),
});
export type TranscriptVersionRequest = z.infer<typeof transcriptVersionRequestSchema>;

export const editSummaryRequestSchema = z.object({
  editedText: z.string().trim().min(1, 'A summary must not be empty').max(50_000),
  expectedVersion: z.number().int().min(1),
});
export type EditSummaryRequest = z.infer<typeof editSummaryRequestSchema>;

export const EVIDENCE_ATTACHMENT_KINDS = ['audio', 'document', 'image'] as const;
export type EvidenceAttachmentKind = (typeof EVIDENCE_ATTACHMENT_KINDS)[number];

/**
 * What is known of a stored file. `missing` and `altered` ones are not served.
 * `unverified` is after a recovery, until the file was compared to its record.
 */
export const STORED_FILE_STATES = ['available', 'missing', 'altered', 'unverified'] as const;
export type StoredFileState = (typeof STORED_FILE_STATES)[number];

/**
 * The source file backing one piece of evidence — metadata only. The bytes
 * themselves are fetched separately, from
 * `GET .../evidence/:evidenceId/attachment/content`.
 */
export interface EvidenceAttachmentView {
  id: string;
  evidenceId: string;
  kind: EvidenceAttachmentKind;
  originalFilename: string;
  contentType: string;
  sizeBytes: number;
  checksumSha256: string;
  fileState: StoredFileState;
  createdAt: string;
}

export interface EvidenceLinkView {
  id: string;
  sessionId: string;
  linkType: EvidenceLinkType;
  fromEvidenceId: string;
  toEvidenceId: string;
  note: string | null;
  createdAt: string;
  createdBy: ActorView;
}

/**
 * Who is reviewing a piece of evidence, and where that review stands.
 * Never carries a restricted participant identity — `reviewerUserId` is a
 * Witness user account (a facilitator/reviewer), not a session participant.
 */
export interface ReviewAssignmentView {
  id: string;
  evidenceId: string;
  reviewerUserId: string;
  assignedBy: ActorView;
  assignedAt: string;
  startedAt: string | null;
  completedAt: string | null;
  status: ReviewAssignmentStatus;
  reassignedFromId: string | null;
  closeReason: string | null;
  version: number;
}

/**
 * A reviewer's question about a piece of evidence and its answer, if any.
 * `respondedBy` is present only once answered.
 */
export interface ClarificationView {
  id: string;
  evidenceId: string;
  reviewAssignmentId: string;
  question: string;
  requestedBy: ActorView;
  requestedAt: string;
  response: string | null;
  respondedBy: ActorView | null;
  respondedAt: string | null;
  status: ClarificationStatus;
  closeReason: string | null;
  version: number;
}

/**
 * What an outcome rests on. The evidence fields are frozen at link time —
 * `evidenceVersion` is the version that was validated, not the evidence's
 * current version, so a later correction cannot silently change what the
 * outcome was justified by.
 */
export interface OutcomeSupportView {
  id: string;
  outcomeType: OutcomeType;
  outcomeId: string;
  basis: OutcomeSupportBasis;
  /** Present only for `validated_evidence`. */
  evidenceId: string | null;
  evidenceVersion: number | null;
  evidenceVerificationStatus: EvidenceVerificationStatus | null;
  /** The evidence's title at read time, for display; absent if unreadable. */
  evidenceTitle?: string;
  /** Required for `institutional_synthesis`. */
  rationale: string | null;
  note: string | null;
  recordedBy: ActorView;
  recordedAt: string;
}

export interface DecisionSummary {
  id: string;
  sessionId: string;
  title: string;
  status: DecisionStatus;
  proposedAt: string;
  confirmedAt: string | null;
  supportCount: number;
  updatedAt: string;
}

export interface DecisionDetail extends DecisionSummary {
  organisationId: string;
  workspaceId: string;
  statement: string;
  proposedBy: ActorView;
  confirmedBy: ActorView | null;
  supersededByDecisionId: string | null;
  supersededAt: string | null;
  reversedAt: string | null;
  closeReason: string | null;
  createdAt: string;
  /** Optimistic-concurrency counter — send back as `expectedVersion` on the next write. */
  version: number;
  /**
   * Server-computed, so a client never reimplements the lifecycle state
   * machine. State-derived only: it does not encode whether the caller holds
   * the authorisation the API will then require.
   */
  permittedActions: DecisionTransitionRequest['action'][];
  canEdit: boolean;
  supports: OutcomeSupportView[];
}

/**
 * `ownerDescription` is plain language and always present; `ownerUserId` is
 * a Witness user account and often absent. Neither is ever a session
 * participant — see `packages/domain/src/commitment.ts`.
 */
export interface CommitmentSummary {
  id: string;
  sessionId: string;
  title: string;
  status: CommitmentStatus;
  ownerDescription: string;
  ownerUserId: string | null;
  dueDate: string | null;
  overdue: boolean;
  supportCount: number;
  updatedAt: string;
}

export interface CommitmentDetail extends CommitmentSummary {
  organisationId: string;
  workspaceId: string;
  description: string;
  proposedBy: ActorView;
  proposedAt: string;
  activatedBy: ActorView | null;
  activatedAt: string | null;
  fulfilledAt: string | null;
  fulfilmentNote: string | null;
  supersededByCommitmentId: string | null;
  closedAt: string | null;
  closeReason: string | null;
  createdAt: string;
  version: number;
  permittedActions: CommitmentTransitionRequest['action'][];
  canEdit: boolean;
  supports: OutcomeSupportView[];
}

export interface ActionItemSummary {
  id: string;
  sessionId: string;
  title: string;
  status: ActionItemStatus;
  priority: ActionItemPriority;
  ownerDescription: string;
  ownerUserId: string | null;
  dueDate: string | null;
  overdue: boolean;
  percentComplete: number;
  supportCount: number;
  updatedAt: string;
}

export interface ActionItemDetail extends ActionItemSummary {
  organisationId: string;
  workspaceId: string;
  description: string;
  progressNote: string | null;
  blockedReason: string | null;
  createdBy: ActorView;
  startedAt: string | null;
  completedAt: string | null;
  closedAt: string | null;
  closeReason: string | null;
  createdAt: string;
  version: number;
  permittedActions: ActionItemTransitionRequest['action'][];
  canEdit: boolean;
  supports: OutcomeSupportView[];
}

export interface ReportSummary {
  id: string;
  sessionId: string;
  title: string;
  audience: ReportAudience;
  status: ReportStatus;
  revision: number;
  supersedesReportId: string | null;
  sourceCount: number;
  approvedAt: string | null;
  publishedAt: string | null;
  updatedAt: string;
}

/**
 * A record the report draws on, as cited.
 *
 * `sourceVersion` is the version frozen at inclusion, not the record's
 * current one. `drifted` says the record has moved since — not an error, but
 * something a reader is entitled to be told rather than have silently
 * papered over.
 */
export interface ReportSourceView {
  id: string;
  sourceType: ReportSourceType;
  sourceId: string;
  sourceVersion: number;
  sourceStatus: string;
  /** The record's title at read time, for display; absent if unreadable. */
  sourceTitle?: string;
  drifted: boolean;
  includedBy: ActorView;
  includedAt: string;
}

export interface ReportDetail extends ReportSummary {
  organisationId: string;
  workspaceId: string;
  purpose: string | null;
  facilitatorSynthesis: string | null;
  unresolvedQuestions: string | null;
  recommendations: string | null;
  createdBy: ActorView;
  submittedBy: ActorView | null;
  submittedAt: string | null;
  approvedBy: ActorView | null;
  changesRequestedReason: string | null;
  firstExportedAt: string | null;
  createdAt: string;
  /** Optimistic-concurrency counter — send back as `expectedVersion` on the next write. */
  version: number;
  /** Server-computed, so a client never reimplements the lifecycle state machine. */
  permittedActions: ReportTransitionRequest['action'][];
  canEdit: boolean;
  canExport: boolean;
  sources: ReportSourceView[];
}

/**
 * Evidence as it appears in a rendered report, after server-side redaction.
 *
 * `content` is *structurally absent* when the participant did not agree to
 * quotation — not an empty string, so a template cannot render a redaction as
 * though it were silence. `attribution` is a label, never an identity: there
 * is no field here that could carry a real name for a participant who did not
 * agree to be named.
 */
export interface RenderedEvidence {
  id: string;
  title: string;
  evidenceType: string;
  attribution: ReportAttributionLabel;
  quotable: boolean;
  content?: string;
  pseudonym?: string;
}

/** Who took part, by count. A report never lists participants — see the API. */
export interface RenderedParticipantSummary {
  total: number;
  named: number;
  pseudonymous: number;
  anonymous: number;
  withdrawn: number;
  attendedInPerson: number;
  attendedOnline: number;
}

export interface RenderedOutcome {
  id: string;
  title: string;
  status: string;
  detail: string;
  /** Plain-language owner, for commitments and actions. Never a participant. */
  owner?: string;
  dueDate?: string;
}

/**
 * A confirmed transcript as it appears in a rendered report — the same
 * redaction shape as `RenderedEvidence` (`content` structurally absent when
 * not quotable), applied to the evidence the transcript belongs to. See
 * `packages/domain/src/report-composition.ts`'s `projectTranscriptForReport`.
 */
export interface RenderedTranscript {
  evidenceId: string;
  evidenceTitle: string;
  attribution: ReportAttributionLabel;
  quotable: boolean;
  content?: string;
  pseudonym?: string;
}

/** A confirmed session summary as it appears in a rendered report. */
export interface RenderedSessionSummary {
  content: string;
}

/**
 * A report composed for reading or export. Everything here has already passed
 * through server-side redaction; the client renders it, it does not filter it.
 */
export interface RenderedReport {
  report: ReportDetail;
  organisationName: string;
  workspaceName: string;
  session: {
    title: string;
    sessionType: string;
    purpose: string | null;
    scheduledStart: string | null;
    location: string | null;
  };
  participants: RenderedParticipantSummary;
  evidence: RenderedEvidence[];
  transcripts: RenderedTranscript[];
  sessionSummary: RenderedSessionSummary | null;
  decisions: RenderedOutcome[];
  commitments: RenderedOutcome[];
  actions: RenderedOutcome[];
  /**
   * Records the report cites that were excluded from this rendering by
   * consent. Counted, never described — the count tells a reader the report
   * is not the whole picture, while naming them would leak what was withheld.
   */
  redactedCount: number;
  generatedAt: string;
}

// ─── Health ──────────────────────────────────────────────────────────────────

export type ComponentStatus = 'ok' | 'degraded' | 'down' | 'not_configured';

export interface HealthComponent {
  status: ComponentStatus;
  detail: string;
  /** Round-trip time in milliseconds, when the check performs I/O. */
  latencyMs?: number;
}

export interface HealthResponse {
  status: 'ok' | 'degraded' | 'down';
  version: string;
  buildId: string;
  instanceName: string;
  profile: string;
  dataResidency: string;
  externalInferenceEnabled: boolean;
  uptimeSeconds: number;
  components: Record<string, HealthComponent>;
  /**
   * Capabilities this build does NOT have. Named explicitly so a user of the
   * Developer Preview is never left guessing whether a missing feature is broken
   * or simply not built yet.
   */
  notImplemented: string[];
}

// ─── Operator visibility (Phase 5, Workstream 4.2) ─────────────────────────────

/**
 * One failed or stuck-attention item across organisations — a triage entry,
 * not a full record. `organisationName` is denormalised here because this
 * view exists precisely so an operator does not have to open each
 * organisation individually to know what needs attention. The `link*` ids
 * are whichever the item actually has (a failed transcript has an evidence
 * id; a failed invitation email does not) — the UI builds a deep link into
 * the existing per-record retry surface from whichever are present, rather
 * than this duplicating retry actions itself.
 */
export interface OperatorFailureItem {
  id: string;
  organisationId: string;
  organisationName: string;
  detail: string;
  reason: string | null;
  occurredAt: string;
  linkWorkspaceId: string | null;
  linkSessionId: string | null;
  linkEvidenceId: string | null;
}

export interface OperatorFailureGroup {
  count: number;
  items: OperatorFailureItem[];
}

/**
 * Cross-organisation "what needs attention" view for Witness's own
 * operators (`agreement:read`'s counterpart for jobs, not billing) —
 * platform-scoped, never reachable via an organisation-scoped role, the
 * same trust boundary `payment:settle` already draws. Deliberately a
 * read-only aggregate of existing state (failed transcripts/summaries,
 * undelivered invitation emails, overdue invoices and rejected payments),
 * not a new job queue or alerting system.
 */
export interface OperatorHealthView {
  transcription: OperatorFailureGroup;
  summaries: OperatorFailureGroup;
  email: OperatorFailureGroup;
  settlement: OperatorFailureGroup;
  generatedAt: string;
}

// ─── Search (Phase 6) ──────────────────────────────────────────────────────────

export const SEARCH_RESULT_TYPES = [
  'session',
  'evidence',
  'transcript',
  'summary',
  'decision',
  'commitment',
  'action_item',
] as const;
export type SearchResultType = (typeof SEARCH_RESULT_TYPES)[number];

/**
 * One matched thing, from a plain scoped-text search across a workspace —
 * "have we discussed this before?", not a knowledge graph or a vector
 * index. Always traceable: `sessionId` and (where the match has one)
 * `evidenceId` are the same ids the rest of the product already uses to
 * link to the source, and `aiGenerated`/`confirmed` say plainly whether a
 * result is someone's own words or a model's, and whether a human has
 * signed off on it yet.
 */
export interface SearchResultView {
  type: SearchResultType;
  sessionId: string;
  sessionTitle: string;
  /** The matched row's own id, for types with a dedicated detail view (evidence, decision, commitment, action_item). */
  entityId: string | null;
  /** The evidence a transcript match belongs to — absent for every other type. */
  evidenceId: string | null;
  title: string;
  snippet: string;
  /** The matched row's own lifecycle status (draft/submitted/proposed/open/…), for display, not for a state machine. */
  status: string | null;
  aiGenerated: boolean;
  /** Only meaningful for AI-generated content (transcript, summary) — `null` for everything else. */
  confirmed: boolean | null;
}

// ─── Agenda ──────────────────────────────────────────────────────────────────

export const AGENDA_ITEM_STATUSES = ['upcoming', 'current', 'completed'] as const;
export type AgendaItemStatus = (typeof AGENDA_ITEM_STATUSES)[number];

export const createAgendaItemRequestSchema = z.object({
  title: z.string().trim().min(1, 'A title is required').max(200),
  description: z.string().trim().max(4000).nullish(),
  promptText: z.string().trim().max(4000).nullish(),
  facilitatorId: z.string().uuid().nullish(),
  sessionId: z.string().uuid().nullish(),
  startAt: z.string().datetime().nullish(),
  durationMinutes: z.number().int().positive().nullish(),
});
export type CreateAgendaItemRequest = z.infer<typeof createAgendaItemRequestSchema>;

export const updateAgendaItemRequestSchema = z.object({
  title: z.string().trim().min(1).max(200).optional(),
  description: z.string().trim().max(4000).nullish(),
  promptText: z.string().trim().max(4000).nullish(),
  facilitatorId: z.string().uuid().nullish(),
  startAt: z.string().datetime().nullish(),
  durationMinutes: z.number().int().positive().nullish(),
});
export type UpdateAgendaItemRequest = z.infer<typeof updateAgendaItemRequestSchema>;

export const agendaItemTransitionRequestSchema = z.object({
  status: z.enum(AGENDA_ITEM_STATUSES),
});
export type AgendaItemTransitionRequest = z.infer<typeof agendaItemTransitionRequestSchema>;

export const reorderAgendaItemRequestSchema = z.object({
  sortOrder: z.number().int().min(0),
});
export type ReorderAgendaItemRequest = z.infer<typeof reorderAgendaItemRequestSchema>;

export interface AgendaItemView {
  id: string;
  workspaceId: string;
  sessionId: string | null;
  title: string;
  description: string | null;
  promptText: string | null;
  facilitatorId: string | null;
  facilitatorName: string | null;
  status: AgendaItemStatus;
  sortOrder: number;
  startAt: string | null;
  durationMinutes: number | null;
  createdAt: string;
  updatedAt: string;
}

// ─── Resources ───────────────────────────────────────────────────────────────

export const RESOURCE_TYPES = ['file', 'link'] as const;
export type ResourceType = (typeof RESOURCE_TYPES)[number];

export const createLinkResourceRequestSchema = z.object({
  title: z.string().trim().min(1, 'A title is required').max(300),
  description: z.string().trim().max(2000).nullish(),
  externalUrl: z.string().trim().url().max(2000),
  sessionId: z.string().uuid().nullish(),
  agendaItemId: z.string().uuid().nullish(),
});
export type CreateLinkResourceRequest = z.infer<typeof createLinkResourceRequestSchema>;

/**
 * Metadata accompanying a `multipart/form-data` file upload — `title` etc.
 * arrive as form fields alongside the file, not as JSON, so this schema
 * validates `req.body` after multer has split the file out.
 */
export const createFileResourceMetadataSchema = z.object({
  title: z.string().trim().min(1, 'A title is required').max(300),
  description: z.string().trim().max(2000).nullish(),
  sessionId: z.string().uuid().nullish(),
  agendaItemId: z.string().uuid().nullish(),
});
export type CreateFileResourceMetadata = z.infer<typeof createFileResourceMetadataSchema>;

export interface ResourceView {
  id: string;
  workspaceId: string;
  sessionId: string | null;
  agendaItemId: string | null;
  title: string;
  description: string | null;
  resourceType: ResourceType;
  originalFilename: string | null;
  contentType: string | null;
  sizeBytes: number | null;
  /** Null for a link. */
  fileState: StoredFileState | null;
  externalUrl: string | null;
  uploadedById: string;
  uploadedByName: string;
  createdAt: string;
}

// ─── Errors ──────────────────────────────────────────────────────────────────

export interface ApiError {
  error: {
    code: string;
    message: string;
    /** Field-level detail for validation failures. */
    fields?: Record<string, string[]>;
    /**
     * Diagnostic detail not meant for direct display — e.g. the raw
     * policy-engine reason behind a `FORBIDDEN` denial. The same detail is
     * always logged server-side too; this field exists for an operator or a
     * developer's console, not for a normal user-facing error message.
     */
    details?: string;
  };
}

// ─── Platform authority ─────────────────────────────────────────────────────

export const PLATFORM_ROLES = ['admin'] as const;
export type PlatformRole = (typeof PLATFORM_ROLES)[number];

export const grantPlatformRoleRequestSchema = z.object({
  email: z.string().trim().toLowerCase().email('A valid email address is required'),
  role: z.enum(PLATFORM_ROLES),
  reason: z.string().trim().min(10, 'A reason of at least 10 characters is required').max(500),
});
export type GrantPlatformRoleRequest = z.infer<typeof grantPlatformRoleRequestSchema>;

export const revokePlatformRoleRequestSchema = z.object({
  reason: z.string().trim().min(10, 'A reason of at least 10 characters is required').max(500),
});
export type RevokePlatformRoleRequest = z.infer<typeof revokePlatformRoleRequestSchema>;

export interface PlatformRoleAssignmentView {
  id: string;
  userId: string;
  email: string | null;
  displayName: string;
  accountState: string;
  oidcLinked: boolean;
  role: PlatformRole;
  createdAt: string;
  updatedAt: string;
}

// ─── Evidence knowledge graph (ADR-0011, ADR-0012, ADR-0026) ───────────────
//
// The closed thirteen-type ontology and lifecycle-state vocabularies are
// declared here rather than imported from `@witness/domain` — same
// licence-boundary reasoning as `REVIEW_STATES` above.
// `contracts-drift.test.ts` in the API service asserts these have not
// drifted from the domain package's own copies.

export const KNOWLEDGE_ENTITY_TYPES = [
  'person',
  'community',
  'organisation',
  'project',
  'meeting',
  'policy',
  'evidence',
  'risk',
  'decision',
  'action',
  'commitment',
  'location',
  'topic',
] as const;
export type KnowledgeEntityType = (typeof KNOWLEDGE_ENTITY_TYPES)[number];

export const TOPIC_SCHEMES = ['general_concept', 'theme', 'issue', 'cultural_concept'] as const;
export type TopicScheme = (typeof TOPIC_SCHEMES)[number];

export const SENSITIVITY_CLASSES = ['public', 'internal', 'confidential', 'restricted'] as const;
export type SensitivityClass = (typeof SENSITIVITY_CLASSES)[number];

export const CANDIDATE_ASSERTION_TYPES = ['entity_attribute', 'relationship'] as const;
export type CandidateAssertionType = (typeof CANDIDATE_ASSERTION_TYPES)[number];

export const CANDIDATE_ASSERTION_STATUSES = [
  'pending',
  'needs_clarification',
  'pending_community_validation',
  'confirmed',
  'corrected',
  'rejected',
  'superseded',
  'expired',
] as const;
export type CandidateAssertionStatus = (typeof CANDIDATE_ASSERTION_STATUSES)[number];

export const KNOWLEDGE_REVIEW_DECISIONS = [
  'approved',
  'rejected',
  'qualified',
  'returned_for_community_review',
  'clarification_requested',
] as const;
export type KnowledgeReviewDecisionType = (typeof KNOWLEDGE_REVIEW_DECISIONS)[number];

export const ASSERTION_LIFECYCLE_STATES = [
  'facilitator_curated',
  'evidence_reviewed',
  'community_validated',
  'approved',
  'published',
  'rejected',
  'superseded',
] as const;
export type AssertionLifecycleState = (typeof ASSERTION_LIFECYCLE_STATES)[number];

export const PERSPECTIVE_TAGS = [
  'contested',
  'minority_perspective',
  'culturally_significant',
  'unresolved',
  'community_restricted',
  'machine_inferred',
] as const;
export type PerspectiveTag = (typeof PERSPECTIVE_TAGS)[number];

export const createKnowledgeDomainRequestSchema = z.object({
  key: z
    .string()
    .trim()
    .toLowerCase()
    .regex(/^[a-z][a-z0-9_]{1,63}$/, "Key must be lower-snake-case, e.g. 'cultural_knowledge'"),
  name: z.string().trim().min(1).max(200),
  description: z.string().trim().max(4000).optional(),
  validationPolicy: z
    .object({
      requiresReviewerValidation: z.boolean().optional(),
      requiresCommunityValidation: z.boolean().optional(),
      permitsExternalPublication: z.boolean().optional(),
    })
    .optional(),
  defaultSensitivity: z.enum(SENSITIVITY_CLASSES).optional(),
});
export type CreateKnowledgeDomainRequest = z.infer<typeof createKnowledgeDomainRequestSchema>;

export interface KnowledgeDomainView {
  id: string;
  workspaceId: string;
  key: string;
  name: string;
  description: string | null;
  validationPolicy: {
    requiresReviewerValidation: boolean;
    requiresCommunityValidation: boolean;
    permitsExternalPublication: boolean;
  };
  defaultSensitivity: SensitivityClass;
  createdAt: string;
}

/** Governance-policy-only edit — `key`, once set, is not mutable (it's how existing candidates/assertions reference the domain by id, not by key, but the key is a stable public handle other tooling may already depend on). */
export const updateKnowledgeDomainPolicyRequestSchema = z.object({
  requiresReviewerValidation: z.boolean().optional(),
  requiresCommunityValidation: z.boolean().optional(),
  permitsExternalPublication: z.boolean().optional(),
});
export type UpdateKnowledgeDomainPolicyRequest = z.infer<
  typeof updateKnowledgeDomainPolicyRequestSchema
>;

export const createKnowledgeEntityRequestSchema = z
  .object({
    entityType: z.enum(KNOWLEDGE_ENTITY_TYPES),
    topicScheme: z.enum(TOPIC_SCHEMES).optional(),
    canonicalLabel: z.string().trim().min(1).max(300),
    definition: z.string().trim().max(5000).optional(),
    sensitivityClass: z.enum(SENSITIVITY_CLASSES).optional(),
  })
  .refine((v) => (v.entityType === 'topic' ? v.topicScheme !== undefined : true), {
    message: 'A topic entity must declare a topicScheme',
    path: ['topicScheme'],
  });
export type CreateKnowledgeEntityRequest = z.infer<typeof createKnowledgeEntityRequestSchema>;

export interface KnowledgeEntityView {
  id: string;
  workspaceId: string;
  entityType: KnowledgeEntityType;
  topicScheme: TopicScheme | null;
  canonicalLabel: string;
  definition: string | null;
  sensitivityClass: SensitivityClass;
  status: 'active' | 'merged' | 'superseded';
  mergedIntoId: string | null;
  ontologyVersion: string;
  createdAt: string;
  aliasCount: number;
}

export const addEntityAliasRequestSchema = z.object({
  aliasText: z.string().trim().min(1).max(300),
  language: z.string().trim().max(20).optional(),
  sourceEvidenceId: z.string().uuid().optional(),
});
export type AddEntityAliasRequest = z.infer<typeof addEntityAliasRequestSchema>;

export interface EntityAliasView {
  id: string;
  entityId: string;
  aliasText: string;
  language: string | null;
  sourceEvidenceId: string | null;
  contributedByName: string;
  createdAt: string;
}

export const mergeKnowledgeEntitiesRequestSchema = z.object({
  mergedEntityId: z.string().uuid(),
  rationale: z.string().trim().min(1).max(2000),
  elevatedAuthorityConfirmed: z.boolean().optional(),
});
export type MergeKnowledgeEntitiesRequest = z.infer<typeof mergeKnowledgeEntitiesRequestSchema>;

/**
 * Read-only preview of what a merge would do, computed against the same
 * invariants `POST :entityId/merge` enforces (self-merge, cross-org, inactive
 * entities, community/person re-identification) — without writing anything.
 * `KNOWLEDGE_GRAPH.md` §6: "a graph that has fused two people is a trust
 * catastrophe", so a steward must be able to see the blast radius (alias and
 * relationship counts on the entity that will be tombstoned) before deciding.
 */
/**
 * Mirrors `@witness/knowledge-graph`'s `GraphNode`/`GraphEdge`/`ProvenanceRecord`
 * (GPL-3.0-or-later) across the same Apache/GPL licence boundary
 * `contracts-drift.test.ts` guards for closed value sets — these three are
 * plain read-model shapes with no enum fields to drift, so no drift test is
 * needed, only field-for-field agreement kept by hand.
 */
export interface GraphNode {
  id: string;
  entityType: string;
  topicScheme: string | null;
  canonicalLabel: string;
  sensitivityClass: string;
  status: string;
  ontologyVersion: string;
}

/**
 * `lifecycleState`/`perspectiveTags` are `null` when the caller lacks
 * `knowledge_provenance:inspect` and the edge's assertion carries the
 * `community_restricted` perspective tag — see
 * `@witness/knowledge-graph`'s `GraphEdge` doc comment (the mirror this
 * type must not drift from, per this file's licence-boundary convention).
 */
export interface GraphEdge {
  id: string;
  fromEntityId: string;
  toEntityId: string;
  relationshipType: string;
  assertionId: string;
  validFrom: string;
  validTo: string | null;
  strength: number | null;
  lifecycleState: string | null;
  perspectiveTags: readonly string[] | null;
}

export interface ProvenanceRecord {
  assertionId: string;
  provenanceChainId: string;
  sourceEvidenceIds: readonly string[];
  confirmedByDisplayName: string;
  confirmedByAttribution: ActorAttribution;
  confirmedAt: string;
  extractionMethod: string;
  extractionModel: string | null;
  extractionModelVersion: string | null;
  confidence: number;
  lifecycleState: string;
  perspectiveTags: readonly string[];
  sensitivityClass: string;
}

export interface MergeKnowledgeEntitiesPreview {
  survivingEntity: KnowledgeEntityView;
  mergedEntity: KnowledgeEntityView;
  canMerge: boolean;
  blockingReason: string | null;
  requiresElevatedAuthority: boolean;
  aliasesToCarryOver: number;
  attributesOnMergedEntity: number;
  relationshipsOnMergedEntity: number;
}

/**
 * Payload shape depends on `assertionType`; validated with a discriminated
 * union so "propose a relationship citing two entities that don't exist
 * yet" is a schema error, not a runtime surprise three services deep.
 */
export const candidateAssertionPayloadSchema = z.discriminatedUnion('assertionType', [
  z.object({
    assertionType: z.literal('entity_attribute'),
    entityId: z.string().uuid(),
    attributeKey: z.string().trim().min(1).max(100),
    attributeValue: z.string().trim().min(1).max(4000),
  }),
  z.object({
    assertionType: z.literal('relationship'),
    fromEntityId: z.string().uuid(),
    toEntityId: z.string().uuid(),
    relationshipType: z.string().trim().min(1).max(64),
    validFrom: z.string().datetime().optional(),
    strength: z.number().min(0).max(1).optional(),
  }),
]);
export type CandidateAssertionPayload = z.infer<typeof candidateAssertionPayloadSchema>;

export const proposeCandidateAssertionRequestSchema = z.object({
  knowledgeDomainId: z.string().uuid().optional(),
  payload: candidateAssertionPayloadSchema,
  sourceEvidenceIds: z
    .array(z.string().uuid())
    .min(1, 'At least one piece of source evidence is required'),
  confidence: z.number().min(0).max(1).optional(),
});
export type ProposeCandidateAssertionRequest = z.infer<
  typeof proposeCandidateAssertionRequestSchema
>;

export interface CandidateAssertionView {
  id: string;
  workspaceId: string;
  knowledgeDomainId: string | null;
  assertionType: CandidateAssertionType;
  payload: Record<string, unknown>;
  sourceEvidenceIds: string[];
  confidence: number | null;
  extractionMethod: 'human_manual' | 'ai_model' | 'rule_based';
  proposedByName: string;
  proposedByKind: ActorKind;
  proposedByAttribution: ActorAttribution;
  status: CandidateAssertionStatus;
  /** Some of its evidence was deleted since it was proposed. */
  evidenceErased: boolean;
  createdAt: string;
}

export const reviewCandidateAssertionRequestSchema = z.object({
  decision: z.enum(KNOWLEDGE_REVIEW_DECISIONS),
  correctedPayload: candidateAssertionPayloadSchema.optional(),
  rationale: z.string().trim().max(2000).optional(),
  reviewStartedAt: z.string().datetime(),
  sensitivityClass: z.enum(SENSITIVITY_CLASSES).optional(),
  perspectiveTags: z.array(z.enum(PERSPECTIVE_TAGS)).optional(),
  groupAttributionId: z.string().uuid().optional(),
});
export type ReviewCandidateAssertionRequest = z.infer<typeof reviewCandidateAssertionRequestSchema>;

export const respondToCandidateClarificationRequestSchema = z.object({
  response: z.string().trim().min(1).max(2000),
});
export type RespondToCandidateClarificationRequest = z.infer<
  typeof respondToCandidateClarificationRequestSchema
>;

export const addPerspectiveTagRequestSchema = z.object({
  tag: z.enum(PERSPECTIVE_TAGS),
});
export type AddPerspectiveTagRequest = z.infer<typeof addPerspectiveTagRequestSchema>;

export interface KnowledgeReviewDecisionView {
  id: string;
  candidateId: string;
  reviewerName: string;
  decision: KnowledgeReviewDecisionType;
  rationale: string | null;
  decidedAt: string;
  reviewDurationMs: number;
}

export interface KnowledgeAssertionView {
  id: string;
  workspaceId: string;
  knowledgeDomainId: string | null;
  candidateId: string | null;
  assertionType: CandidateAssertionType;
  confidence: number;
  sensitivityClass: SensitivityClass;
  lifecycleState: AssertionLifecycleState;
  perspectiveTags: PerspectiveTag[];
  groupAttributionId: string | null;
  provenanceChainId: string;
  createdAt: string;
}

export interface KnowledgeProvenanceChainView {
  id: string;
  sourceEvidenceIds: string[];
  extractionMethod: 'human_manual' | 'ai_model' | 'rule_based';
  extractionModel: string | null;
  extractionModelVersion: string | null;
  confirmedByName: string;
  confirmedAt: string;
}

// ─── Effective commercial configuration (ADR-0034's sibling commercial-entitlement work) ───

export interface ResourceProfileView {
  code: string;
  name: string;
  description: string;
  computeClass: string;
  memoryClass: string;
  storageQuotaBytes: string;
  concurrencyLimit: number;
  workerAllocation: number;
  jobLimit: number;
  backupProfile: string;
  retentionProfile: string;
}

export interface ResolvedEntitlementView {
  key: string;
  value: boolean | number | string;
  source: 'PLAN' | 'SUBSCRIPTION_OVERRIDE';
}

/**
 * Every field here is already resolved server-side through the one
 * authoritative resolution path (Organisation + Subscription + Plan +
 * Overrides -> evaluateEntitlements() -> resolveEffectiveCommercialConfiguration()).
 * Deliberately omits each override's `reason` text -- that is commercial
 * negotiation detail for platform administration, not an ordinary
 * organisation member's self-service view.
 */
export interface EffectiveCommercialConfigurationView {
  organisationId: string;
  subscriptionStatus: string;
  planCode: string;
  deploymentIsolation: 'SHARED' | 'ISOLATED_DATA' | 'DEDICATED' | 'SOVEREIGN';
  supportLevel: string;
  resourceProfile: ResourceProfileView | null;
  entitlements: ResolvedEntitlementView[];
}

/** The platform-administration view additionally carries each override's reason. */
export interface SubscriptionEntitlementOverrideView {
  id: string;
  entitlementKey: string;
  value: boolean | number | string;
  reason: string;
  createdAt: string;
  updatedAt: string;
}

export const createSubscriptionEntitlementOverrideRequestSchema = z
  .object({
    entitlementKey: z.string().min(1),
    value: z.union([z.boolean(), z.number(), z.string()]),
    reason: z.string().trim().min(1, 'A reason is required for every commercial override.'),
  })
  .strict();
export type CreateSubscriptionEntitlementOverrideRequest = z.infer<
  typeof createSubscriptionEntitlementOverrideRequestSchema
>;

/** Desired commercial allocation is separate from provider-verified observed infrastructure. */
export interface TenantProvisioningView {
  organisationId: string;
  tenantId: string;
  tenantAssignment: string;
  desired: {
    deploymentIsolation: 'SHARED' | 'ISOLATED_DATA' | 'DEDICATED' | 'SOVEREIGN';
    resourceProfileCode: string;
    storageQuotaBytes: string;
    configurationFingerprint: string;
  };
  observed: {
    state: 'NOT_PROVISIONED' | 'PENDING' | 'READY' | 'DEGRADED' | 'FAILED';
    deploymentIsolation: 'SHARED' | 'ISOLATED_DATA' | 'DEDICATED' | 'SOVEREIGN' | null;
    resourceProfileCode: string | null;
    configurationFingerprint: string | null;
    verifiedAt: string | null;
    detail: string;
    evidenceReference?: string | null;
  };
}
