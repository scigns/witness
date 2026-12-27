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

### Keeping the account

A personal workspace is only as safe as the sign-in to it. Many people sign in with a work address,
and whoever keeps that mailbox can reset the password. So people can add a second sign-in, and remove
the first (founder's decision, 2026-12-25).

**What each sign-in reaches**

The founder approved the personal sign-in as a boundary around private data, not only around the
sign-ins (2026-12-25), and refined it the next day: work sign-ins reach only their own memberships,
one that an organisation provided is never personal, and a personal one has to be separate.

- A sign-in is personal when its owner says that they alone control it, whoever employs them.
- Only a personal sign-in reaches what is private to the account: the personal workspace by any route,
  the personal export, deletion and retention, every address but its own, and the account's settings.
- Beside a personal one, any other sign-in reaches only the memberships given to it. A membership is
  given to the sign-in with the address the organisation knows the person by, or that an invitation
  was sent to. Unrelated institutions, and any platform role, need the personal one.
- The personal one reaches everything on the account, institutions included. Losing a work sign-in
  does not end a membership. That stays the institution's decision.
- With only a work sign-in, nothing private opens. The personal workspace is kept as it is, and the
  profile page says why.
- The session decides, not the account, and it is read again for every decision. So marking or
  removing a sign-in takes effect at once in sessions already open. A session without a known sign-in
  counts as one that is not personal. Changes check it again inside their transaction.

**What can be a personal sign-in**

- Not one that an organisation provided. That is any sign-in given a membership of an organisation or
  one of its workspaces, or whose address either ever invited, guests included. It is recorded on the
  sign-in by the database and stays after the membership ends or another sign-in is added. The owner
  has to add another. One that was personal before an organisation invited it stays personal.
- Its address is verified, and separate from every work address the account has or had: another
  mailbox, and not at the same organisation. Addresses at one domain, or parts of it, count as one
  organisation, except at public mail providers. Where the domain is unclear, Witness refuses.
- If the identity provider later reports an address for it that is not separate, or not verified, what
  is private closes. It is audited, and opens again once the provider reports a separate, verified
  one. Work sign-ins gain nothing meanwhile. If instead a work sign-in's address changes to one that
  is not separate, only the work sign-in loses it. An employer cannot shut the owner out that way.

**Who can change sign-ins**

- Only the account's owner. No route names another person's account, whatever the caller's role, and
  none moves a personal workspace to another account.
- Once there is a personal sign-in, only a personal one can add or remove one, or choose where Witness
  writes. So holding a former employee's mailbox is not enough to push the owner out.
- Every change needs the identity provider to have checked who they are in the last ten minutes, by
  its own signed `auth_time`. A session left open is not enough. A provider that sends no `auth_time`
  lets nobody change a sign-in.
- The one being added has to be proved then and there, with a verified address, in the very session
  that asked. When they come back the account, the session, how recent the proof is and what the
  sign-in may do are all checked again, held still until it is added. Ending the session ends the
  attempt.
- The one in use cannot be removed, so one that works is always left.
- A suspended or closed account cannot be opened by any of its sign-ins, and keeps its addresses.

**Whose an address is**

- One account's, or nobody's, whichever of its sign-ins has it. The database enforces it for every
  way of writing, so two claims at once cannot both succeed.
- Accounts are never joined, and a sign-in never moves, because an address matches. If the identity
  provider reports an address that another account has, this sign-in is left with none.
- Pending invitations end with the address they were sent to, on whichever sign-in it was. Accepting
  one checks the live session and that this sign-in has the address, inside the same transaction.
- An invitation is taken up only by the very sign-in it was given to, while the provider vouches for
  the address it was sent to on that sign-in. This holds for an organisation and for a workspace. A
  personal sign-in on the same account, or another verified address, is not enough: the person signs
  in with the invited one. If no sign-in was recorded, the one that has the address takes it up.
- A workspace invitation is sent to a new person at the address the inviter gave. An address that an
  account already has is written to only while the provider vouches for it on that account.
- For 90 days after an address is removed, nobody can invite it or open an account for it, unless
  somebody proves it on an account again with a new identity. The operator can set another number of
  days (`WITNESS_REMOVED_ADDRESS_QUARANTINE_DAYS`), which applies to later removals. Then it may be
  given to a new person, whose account starts empty. The end of it restores nothing by itself.
- When the provider says nothing about an address, or not whether it is verified, the address stays
  on the account but is used for nothing: no message is sent to it, no invitation is matched or taken
  up with it, and the owner cannot choose it. What the sign-in opens does not change, because the
  person did prove that sign-in. It is used again once the provider vouches for it. An address the
  provider says is not verified comes off the account.

**What removing one ends**

- The identity itself, for good. Witness keeps the provider's id for it, without an end date, and the
  database refuses to link it again to any account, the same one included. So the old password, a
  session still open at the provider and an old or new reset link open nothing, also after the address
  is invited again. The new person needs a new identity that verifies the address, which means that
  whoever runs the identity provider deletes the old one first.
- Every other session, sign-ins being added, and recording links made for the account. Which of them
  came from the removed one is not always known, so all go. Setting up the first personal sign-in by
  adding one ends recording links too. Witness issues no refresh tokens.
- A password reset link belongs to the identity provider and can still be used there. It opens nothing
  in Witness, before or after the reset.
- The account, its workspaces, memberships and audit identity stay as they were.

**Where Witness writes**

- The notification address is kept apart from the sign-ins. The owner picks it from the addresses
  they have verified. It is read when a message is sent, not when it is queued, and an address that
  no sign-in still has verified is never used. If a personal one goes, no work one takes its place.
- An address taken off an account is remembered as a hash, so that Witness sends nothing more to it.
  The one exception is a single notice that something changed, with the same words the owner gets and
  no name, content or address. It is how an owner would learn that somebody else made the change.
- Organisations see no address for that person afterwards. They are not shown the private one.

**What this leaves open**

R-23 in the [risk register](../../docs/governance/RISK_REGISTER.md) lists it. The main ones:

- Witness cannot check that a personal sign-in is personal. On an account with only a work sign-in,
  whoever holds that mailbox could set up one of their own before the owner does.
- Separate addresses do not prove separate control. A mailbox can forward to work, and an employer can
  own a domain that nobody on the account signs in to work with.
- An address that is no longer verified is learned of when that sign-in is next used.
- A message already handed to the mail server when an address is removed cannot be called back.
  Security notices are sent once and not retried.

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

The founder requires these. They are not built, so no test covers them, and passing isolation tests
say nothing about them:

- **Assisted recovery:** someone who loses every sign-in cannot get back in. Nothing is deleted,
  reassigned or opened to an institution because of it. Help from Witness staff waits for a governance
  policy of its own, to be decided with exceptional support access.
- **Suspended or closed accounts:** Witness has no way to suspend or close an account yet. When it
  does, it must say what the owner can still take with them.

These concern infrastructure access and are required before commercial release:

- **Backup encryption:** built since, for the databases and for copies of stored files
  ([ADR-0037](ADR-0037-recovery-from-copies-outside-production.md)). Not in use: no key or store exists.
- **Key management:** who holds the keys, kept apart from the backups, with tested rotation.
- **Access auditing:** a record of who reaches the database, storage, server or backups directly.
- **Backup retention:** how long a backup is kept, and how deleted content leaves it.
- **Controlled restoration:** who may restore, with whose approval, where to, and a record of it.

## Rollback

The column is nullable and additive. The previous release would run, but would list a personal
container to its owner as an organisation, so prefer a forward fix.

Once anyone has removed a sign-in, their account may have no address of its own, which an API from
before second sign-ins cannot read. Roll forward from then on.
