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

External collaborators also had no end date: access lasted until somebody remembered to revoke it.

## Decision

> The workspace named in the URL is the active workspace. No session, cookie or token holds one, and
> the server authorises every request against the workspace in its path.

1. **Records are workspace resources**, served only under `/api/v1/workspaces/:workspaceId/records`.
   Every query filters by that workspace; another workspace's record id answers 404. The unscoped
   route is removed, not deprecated, because keeping it would keep the leak.
2. **Records that predate this decision keep `workspace_id = NULL` and are returned by no route.**
   Nothing stored says where they came from. They are not guessed at and not deleted; an operator
   must assign each one.
3. **A workspace membership may carry `expires_at`** (exclusive). It is evaluated on every read, so
   access ends on time without a scheduled job. Revocation stays terminal.
4. **Clients may remember the last workspace as a convenience only.** With several workspaces and
   none remembered, the person chooses. The browser and the mobile app read the same `/api/v1/me`
   contract.

## Options considered

- **Active workspace stored in the server session.** Rejected: two tabs, or a phone and a laptop,
  would silently change each other's context, and a capture could land in the wrong institution.
- **Assign old records to the only or oldest workspace.** Rejected: it would fabricate provenance
  (P3) and could disclose one organisation's records to another.
- **Expiry by scheduled job.** Rejected: access would outlive its end date whenever the job was late.

## Consequences

**Positive:** links are shareable and unambiguous, tabs are independent, and tenant isolation for
records is enforced by the server and covered by tests against PostgreSQL.

**Negative:** clients of `/api/v1/records` must move to the scoped route. Operators with existing
records must decide where each belongs before users see them again.

**Not decided here:** personal workspaces, per-workspace profiles, end dates on organisation
memberships, and database row-level security.

## Rollback

Both columns are nullable and additive, so the previous application version runs against the migrated
schema. Rolling the application back restores the unscoped records route, and with it the
cross-organisation exposure; prefer a forward fix.
