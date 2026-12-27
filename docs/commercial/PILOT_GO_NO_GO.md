# Controlled institutional pilot go/no-go

**Owner:** Product Director
**Status:** Mandatory deployment decision framework
**Review:** Before proposal commitment, before real data and before production launch

## Required perspectives

A decision requires recorded input from Product, Engineering/Security, Commercial and the Customer
Sponsor. Absence of one perspective is a condition or no-go, not implicit approval.

## Decision states

- **GO:** all mandatory commercial/pilot controls and ownership are evidenced. Before confidential
  or real institutional data is used, the applicable operational real-data gate in
  [Pilot 1 readiness](../operations/PILOT_1_READINESS.md) must also be explicitly `GO`.
- **GO WITH CONDITIONS:** bounded conditions have owners, evidence, due points and an explicit rule
  for stopping if unmet, and are permitted by the existing operational readiness model. A
  commercial `GO WITH CONDITIONS` never permits confidential or real institutional data while the
  operational real-data gate is not `GO`.
- **NO-GO:** an unacceptable fit, safety, authority, operational or commercial condition exists.

## Assessment dimensions

Use-case fit; request classification; deployment topology; security; data sovereignty; consent;
identity; support ownership; commercial terms; procurement; backup/restore; migration; incident
handling; success measures; and exit/retention arrangements.

## Recovery requirements

Backup and restore are `READY` only with evidence, from the deployment itself, of each of these. That
the software exists, or passed its tests, is not such evidence. All are open today.

- A backup store and a security archive that were approved for data residency and governance, with
  credentials and administrators apart from each other and from production. AWS S3 is the preferred
  first candidate, not an approved one.
- Two custodians who keep the private key and its passphrase offline and apart, and a recovery that
  took both of them.
- Retention periods approved after legal and data governance review, the 750 days for copies of files
  included, and privacy information that says how long erased content stays in encrypted backups.
- Somebody outside production who verifies the backups and the copies of files every day, and is told
  when that fails.
- A [drill on a second host](../operations/DATABASE_RELEASE_GATES.md#what-blocks-a-production-release)
  that recovered both databases, the identity provider and the stored files together, and ended with
  `"complete": true` for the files.
- An owner and a date for files that a recovery puts in quarantine.
- What people are told who lose their sign-in: staff-assisted recovery is not built (R-23).

## Non-negotiable no-go triggers

Known cross-tenant exposure; unresolved consent basis for the proposed workflow; unsupported or
misrepresented deployment; no accountable operator; no recovery plan for required data; a
recovery that is incomplete, or presented as complete when it is not; customer expectation of
autonomous institutional decisions; contractual claims the supplier cannot support; or real
confidential data before readiness evidence exists.

Use the reusable [template](templates/PILOT_GO_NO_GO_TEMPLATE.md). A documented condition is not an
implemented control. This framework references, and does not replace or duplicate, the
authoritative operational real-data gate.
