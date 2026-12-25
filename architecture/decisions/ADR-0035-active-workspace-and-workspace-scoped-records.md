# ADR-0035: The URL names the active workspace, and every record belongs to one

| | |
|---|---|
| **Status** | Proposed |
| **Date** | 2026-12-25 |
| **Deciders** | Engineering (this slice), pending founder ratification |
| **Consulted** | `docs/architecture/TENANCY_RECONCILIATION_RECOMMENDATION.md` |
| **Informed** | Architecture, Security, Mobile |
| **Supersedes** | — |
| **Related** | ADR-0013, ADR-0028, ADR-0034 |
| **Principles engaged** | P1, P3, P6 |

## Context

One Witness identity can already belong to several organisations and workspaces (ADR-0028), but the
product had no notion of which one a person is working in. Two consequences followed:

- `/api/v1/records` carried no scope. A role in any organisation was enough to read, and for a
  reviewer to review, the records of every organisation. `record` had no column that could say
  otherwise.
- Workspace and organisation lists ignored membership state, so a suspended or revoked member could
  still see names and descriptions.
- Roles held in a workspace and roles inherited from its organisation were combined without a rule
  for when they disagree. Revoking someone's workspace membership did nothing if they also held an
  organisation role.
- Knowledge routes name both an organisation and a workspace, but only the organisation was
  authorised. Pairing your own organisation with another organisation's workspace reached its
  knowledge.

External collaborators also had no end date: access lasted until somebody remembered to revoke it.

## Decision

> The workspace named in the URL is the active workspace. No session, cookie or token holds one, and
> the server authorises every request against the workspace in its path.

1. **Records are workspace resources**, served only under `/api/v1/workspaces/:workspaceId/records`.
   Every query filters by that workspace; another workspace's record id answers 404. The unscoped
   route is removed, not deprecated, because keeping it would keep the leak.
2. **Records that predate this decision keep `workspace_id = NULL` and are returned by no route.**
   Nothing stored says where they came from. They are not guessed at and not deleted; an operator
   must assign each one. `scripts/ops/preflight-workspace-scoping.sql` lists them.
3. **A workspace membership may carry `expires_at`** (exclusive). It is evaluated on every read, so
   access ends on time without a scheduled job. Revocation stays terminal.
4. **A direct restriction overrides inherited authority.** If a person's own membership of a
   workspace is suspended, revoked or expired, they have no role there, whatever role they hold in
   the parent organisation. Having no direct membership is not a restriction, so organisation
   administrators keep reaching workspaces they were never added to. The rule is one domain
   function, `isWorkspaceAccessRestricted`, applied in role resolution (and so in every guarded
   route), workspace lists, `/api/v1/me`, facilitator eligibility and signed-in session joining.
5. **There is no institutional override.** Another administrator can lift a suspension or an end
   date. Because the rule would otherwise let a workspace administrator shut the institution out,
   only an organisation administrator may restrict another organisation administrator.
6. **A route naming an organisation and a workspace is authorised for the workspace**, and denied if
   the workspace is not in that organisation.
7. **Membership changes are serialised.** The row is locked, read, decided and written in one
   transaction, so nothing can write over a revocation.
8. **Access derived from an organisation ends with it** (founder decision, 2026-12-25). An internal
   workspace membership gives nothing once its holder's membership of that workspace's organisation
   is revoked or suspended. External collaborators (ADR-0028) are judged on their own membership,
   and other organisations are unaffected. It is evaluated on read, so there is no cascade to fail
   part way. Someone who left may return only by accepting a new external invitation, on its
   terms. That invitation cannot lift a suspension or a passed end date on the workspace
   membership itself; an administrator must do so first, which is audited separately. A capture
   token minted by a signed-in join is checked the same way on every use.
9. **What a person issued for the institution stays the institution's** (founder decision,
   2026-12-25). When an organisation membership is revoked, one transaction also:
   - cancels the pending invitations that person answers for, unless an administrator of the
     organisation took them over first;
   - revokes a join link they issued or facilitated, unless its issuer still belongs or the
     session's primary facilitator is a signed-in member who holds, at that moment, a role able to
     run sessions in that workspace ("somebody at the organisation" is not accountable, a named
     person is);
   - revokes their own capture tokens, except in workspaces they hold on an external invitation.

   Each withdrawal has its own audit event with a reason. Sessions they facilitate are listed for
   reassignment, never reassigned automatically. Evidence, decisions, knowledge and past audit events
   are not touched. Suspension withdraws nothing: invitations and links that depend on the suspended
   person are refused while it lasts, and lifting it revives nothing revoked or expired meanwhile.
   Answering for something takes a working account and a role that could issue it today, not
   membership alone. A session is handed over only to someone able to run it there, and once its
   facilitator no longer could, only by an administrator of the organisation. The audit event of a
   handover names both people, the administrator and the time. The preview is advisory: ending the
   membership locks the affected rows and judges them again. Issuing takes a shared lock on the
   issuer's membership and leaving an exclusive one, so nothing can be issued on authority that
   has just ended. Closing a session revokes its join links too. Retrying a join mints a new
   capture token, so it meets every condition of a first join except that it takes no further
   place on the link.

   **Activating an account admits nobody by itself.** Each organisation invitation is judged on its
   own at sign-in. If nobody can answer for one while another institution's stands, its membership
   goes `on_hold`: not good standing, so it gives nothing anywhere, and still found and cancelled
   when its inviter leaves. It is taken up at a later sign-in once someone can answer for it, or when
   an administrator activates it. Inviting an account that already exists, or inviting one again,
   starts `on_hold` for the same reason: the account may be in use already.

   **An invitation nobody is recorded as answering for admits no one.** That covers those sent
   before responsibility was recorded. It is shown as such, never attributed, and waits until an
   administrator of the organisation takes responsibility, which is audited. Two things are not
   invitations and are unaffected: memberships of people who have already joined, and those an
   administrator or operator made `active` directly, which is a recorded decision in itself.

10. **Clients may remember the last workspace as a convenience only.** With several workspaces and
    none remembered, the person chooses. The browser and the mobile app read the same `/api/v1/me`
    contract.

This amends ADR-0028 in two respects: role resolution considers a restricting workspace membership
before inherited roles, and internal workspace access no longer outlives organisation membership.
How memberships and roles come to exist is unchanged.

## Options considered

- **Active workspace stored in the server session.** Rejected: two tabs, or a phone and a laptop,
  would silently change each other's context, and a capture could land in the wrong institution.
- **Assign old records to the only or oldest workspace.** Rejected: it would fabricate provenance
  (P3) and could disclose one organisation's records to another.
- **Combine direct and inherited roles regardless of restriction (the previous behaviour).**
  Rejected: revoking access that remains usable is worse than not offering revocation.
- **An audited override that lets an organisation administrator re-enter.** Deferred: a second
  administrator already covers the need, and an override deserves its own approval.
- **Expiry by scheduled job.** Rejected: access would outlive its end date whenever the job was late.

## Consequences

### Positive

Links are shareable and unambiguous, tabs are independent, and tenant isolation for
records is enforced by the server and covered by tests against PostgreSQL.

### Negative

Clients of `/api/v1/records` must move to the scoped route. Operators with existing
records must decide where each belongs before users see them again. A revoked person cannot be
re-admitted to the same workspace, because membership is unique per person and workspace.

### Not decided here

- Whether a person revoked from a workspace itself can be re-admitted.
- An institutional override, deferred to the delegated governance work. No administrator bypass is
  to be added before then.
- Handing an invitation to a named third person, or any delegation beyond an administrator taking it
  over.
- Personal workspaces, per-workspace profiles, end dates on organisation
  memberships, and database row-level security.

## Rollback

All added columns are nullable and additive, so the previous application version runs against the migrated
schema. It treats an `on_hold` membership as giving no access, but cannot list its organisation's
members until that membership is activated or revoked. Rolling the application back restores the
unscoped records route, and with it the cross-organisation exposure; prefer a forward fix.
