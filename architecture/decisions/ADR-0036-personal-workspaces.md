# ADR-0036: A personal workspace is an ordinary workspace in a container with one member

| | |
|---|---|
| **Status** | Proposed |
| **Date** | 2026-12-25 |
| **Deciders** | Engineering (this slice), pending founder ratification |
| **Consulted** | Master Product and Engineering Directive, section 9 |
| **Informed** | Architecture, Security, Mobile |
| **Supersedes** | — |
| **Related** | ADR-0028, ADR-0034, ADR-0035 |
| **Principles engaged** | P1, P3, P6 |

## Context

A person needs a private workspace that no employer or institution can reach and that outlives any
of their memberships. Every workspace belongs to an organisation today, and the tables beneath a
workspace carry `organisation_id` as their tenant boundary.

## Decision

1. **The container is an `organisation` row with `personal_owner_id` set.** Tenant isolation, storage
   limits, audit and authorisation then apply without a second code path. There is at most one per
   person, created only when they ask for it.
2. **The database keeps it to one member.** Triggers refuse any membership, role, invitation or join
   link for anyone else, any change of owner, and any move of a workspace into or out of it. The role
   that owns the tables can still disable a trigger.
3. **The owner may write, review and approve, and administers nobody.** They hold the contributor and
   reviewer roles, not administrator.
4. **It is never presented as an organisation.** Lists of organisations, the operator's included,
   leave it out, and clients read `personal` on the workspace. The operator's health page counts a
   failed job in one but shows no title, reason or link.

## Options considered

- **Make `organisation_id` nullable.** Rejected: every table and query would gain a case in which the
  tenant boundary is missing.
- **A separate set of personal tables.** Rejected: it would duplicate consent, evidence, knowledge
  and audit, and the copies would drift.

## Consequences

### Positive

Existing isolation tests and controls cover personal workspaces, and ending an institutional
membership cannot affect one.

### Negative

Anything that enumerates organisations must leave personal ones out.

### Taking a copy out

The owner can download their account, memberships, profiles and everything in the workspace, with
provenance and audit history, as one ZIP archive. It holds no institutional content. The archive is
streamed to its owner, not stored by Witness, and not encrypted.

Every export also holds the history of items since deleted. The event recording a deletion names what
the item was deleted from, so the item is placed by that and never by a guess. The rules below apply
to that history too: an event that mentions anything withheld loses its detail.

**Permission basis.** The copy is an archive for the owner's own use, so what a participant gave is
in it only while they agree to participation and `internal_use`, asked of `ConsentPolicyService`
when the copy is made. Recordings, other uploads, transcripts, AI processing and knowledge also need
the category that governs that use. It is not external reporting or publication: those categories
are neither needed for the copy nor implied by it, and the README says so.

- Without that consent, the item is left out with whatever refers to it: transcripts, uploads, links,
  summaries, knowledge, and reports that list it as a source. The participant is redacted. The
  manifest counts what was left out by kind, and identifies none of it.
- A participant's account appears only if they are named, visible to all and consenting. Evidence
  says who gave it only if it is attributed, not restricted, and they still agree to attributed
  quotation.
- Evidence that was itself withdrawn is left out in the same way, whatever its participant still
  agrees to. So is evidence that came from a participant and no longer records which, read from its
  own history as well as its attribution. Evidence that never had a participant is included.
- Restricted knowledge is left out with everything that states it and the evidence it was drawn
  from, whoever exports it: entities with a community restriction, assertions tagged
  `community_restricted`, and either where its sensitivity is `restricted`.
- An institution's export follows the same rules, and leaves out `confidential` knowledge too. Being
  an administrator is permission to take the copy, never to see past consent or a restriction.
- **Known limitation:** evidence once attributed to a participant and later corrected to have none is
  always left out, even if the first attribution was a mistake. Nothing recorded tells a mistake
  from a lost link, so the export assumes the link was lost.
- **Accepted limitation:** text a person wrote, such as a decision, is included as written, even if
  it repeats what a participant said. Witness does not record what such text drew on, so this is
  left to later governance and provenance work. The README says so.

**Provenance.** Audit hashes are of the original records and the manifest's checksums are of the
files. An event that lost details is marked `redacted` and cannot be rehashed. Its id is omitted,
because the id and the hash together would confirm a guess at the participant removed. History is
selected by the kind and id of each exported item, never by ids found in text or JSON.

### Keeping and deleting

Personal content is kept until its owner deletes it (founder's decision, 2026-12-25). They can
delete a record, or a session that is not open, at any time and after seeing what goes with it. They
can also set a period that lists what is older, as a reminder: it deletes nothing. No institution's
period applies, nobody else can delete it or put it on hold, and there is no route that names another
owner.

What is erased, what stays in the audit history, the check that it is still what they reviewed, the
retries until every file is gone, and the refusal where a community has restricted the knowledge
drawn from a session are the same as for an institution. Backups are not reached.

### What the isolation covers

- **Through Witness:** no other account can open a personal workspace. That includes an employer, a
  former employer, another institution and a platform administrator. Tests cover this.
- **Beneath Witness:** nothing here stops someone with access to the database, the file storage, the
  server or a backup from reading the content. This is access control, not encryption, and Witness
  does not record access of that kind. What limits it is how each deployment is run.

A database backup holds every personal workspace in the deployment beside institutional content, so
it must not be handed to an institution as its export.

### Not decided here

- Personal plans and prices. The free plan's limits apply.
- Copying content between a personal workspace and an institution. Nothing moves automatically.

### Outstanding requirements

The founder requires this. It is not built, so no test covers it, and passing isolation tests say
nothing about it:

- **Ownership continuity:** what happens to the workspace when its owner loses their sign-in, or
  their account is suspended or closed.

These concern infrastructure access and are required before commercial release:

- **Backup encryption:** Witness's backup scripts write unencrypted files. Encrypting them is left to
  the operator today.
- **Key management:** who holds the keys, kept apart from the backups, with tested rotation.
- **Access auditing:** a record of who reaches the database, storage, server or backups directly.
- **Backup retention:** how long a backup is kept, and how deleted content leaves it.
- **Controlled restoration:** who may restore, with whose approval, where to, and a record of it.

## Rollback

The column is nullable and additive. The previous release would run, but would list a personal
container to its owner as an organisation, so prefer a forward fix.
