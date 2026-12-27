# Database release gates

**Status:** Built and rehearsed on disposable containers; not used in production

**Owner:** Witness Platform Operations

Conditions for every production release. None can be waived by leaving a setting out. Meeting them
authorises nothing: a deployment, a production migration, a restoration and any cloud infrastructure
each still need the founder's authorisation.

## What is done, tested and outstanding

"GitHub" means a check that every pull request must pass. "Rehearsal" means
`scripts/release/rehearse_recovery.py`, which is one of them.

| Safeguard                                                                                           | Implemented                                    | Tested by                                                                                                                                     | Outstanding before production                                                   |
| --------------------------------------------------------------------------------------------------- | ---------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| An API serves only a database with exactly its own migrations                                       | Yes                                            | GitHub: `restoration.live.test.ts`; rehearsal                                                                                                 | None known                                                                      |
| Changes that take something away are journalled as they are made, sign-ins and their types included | Yes                                            | GitHub: a test that covers every kind                                                                                                         | A new column of that sort needs a trigger and a handler                         |
| Nobody is told that one is final before the archive has it                                          | Yes                                            | GitHub, with the API killed and its database dropped straight after the answer; rehearsal, with both containers killed and the volume deleted | A host that really loses power. The archive's own durability is its provider's  |
| It is not said by another API instance either, or after the first one was lost                      | Yes                                            | GitHub: two running instances, the archive out of reach, one of them killed                                                                   | An installation that really runs two                                            |
| A recovered sign-in reaches no more than it did                                                     | Yes                                            | GitHub, with a backup from before the personal sign-in                                                                                        | A way back for people whose personal sign-in was lost (staff-assisted recovery) |
| Nothing is sent to an address its owner had replaced                                                | Yes                                            | GitHub, with a backup from before the personal address was chosen                                                                             | None known                                                                      |
| A recovered role permits no more than either record of it                                           | Yes                                            | GitHub: every pair of roles, in every scope                                                                                                   | None known                                                                      |
| The journal is numbered, chained, signed and bound to one environment                               | Yes                                            | GitHub: `evidence.test.ts`; rehearsal                                                                                                         | A signing key made and kept by whoever is chosen for it                         |
| It is sent to an archive that the service cannot change or delete from                              | The service                                    | Rehearsal, with an S3-compatible store and Object Lock                                                                                        | **The AWS account, bucket, policies and people.** Never tried against AWS       |
| A recovery needs a checkpoint that production cannot make                                           | Yes                                            | GitHub; rehearsal, with separate rights for each                                                                                              | Somebody to keep the key and run the hourly check                               |
| No checkpoint is made or relied on where the archive is not protected                               | Yes                                            | GitHub; rehearsal, without encryption, versioning, Object Lock, enough retention, and a lock on what was there before                         | The same against AWS                                                            |
| Old copies are recognised, disk snapshots included                                                  | Yes                                            | GitHub, with copied databases; rehearsal, with a copied volume                                                                                | A snapshot by the actual hosting provider                                       |
| Nothing is served without the archive's confirmation                                                | Yes                                            | GitHub; rehearsal, with the archive stopped                                                                                                   | None known. 15 minutes is accepted for the pilot                                |
| The operator is told by email, and people see why Witness is closed                                 | Yes                                            | GitHub, without a mail server                                                                                                                 | A real address, and a real message received                                     |
| The API, background work and graph worker all enforce this                                          | Yes                                            | GitHub; rehearsal                                                                                                                             | None known                                                                      |
| Recovery needs the whole record, and repeats what it says                                           | Yes                                            | GitHub; rehearsal                                                                                                                             | A drill with a copy of real data, by the people who would do it                 |
| First enrolment is separate, and cannot stand in for recovery                                       | Yes                                            | GitHub; rehearsal                                                                                                                             | Enrolling production, once. As a part of `deploy.sh`: with a stand-in only      |
| `deploy.sh` rehearses restoring its own backup before it changes anything                           | Yes                                            | Rehearsal, with the real script and images                                                                                                    | A run on the production host                                                    |
| Backups are encrypted, off the host, and end                                                        | The software. [Lifecycle](BACKUP_LIFECYCLE.md) | GitHub; rehearsal, with a host that is recovered from the store alone                                                                         | The store, its people and approved periods (R-20)                               |
| A backup is checked against the archive before any of it is run                                     | Yes                                            | GitHub, with one that somebody else encrypted for the right key; rehearsal                                                                    | None known                                                                      |
| An installation of PR 310 or 311 is taken over with a recoverable backup before and after           | Yes                                            | GitHub: from both schemas; `deploy.test.py`. By hand with the PR 310 release itself                                                           | A run on the production host                                                    |
| Staff-assisted recovery                                                                             | No                                             | No                                                                                                                                            | Deferred by the founder, until it has a governance policy                       |

### What blocks a production release

Each of these does so by itself. None is done, and none of the checks above stands in for it.

1. **Recovery of the identity provider**: [built and tested](IDENTITY_PROVIDER_RECOVERY.md), and not
   done on a real host. Its certificate, the keeper of its key and a drill are missing.
2. **Recovery of stored files**: [built and tested](STORED_FILE_RECOVERY.md), and not done on a real
   host. Its bucket, approved periods and a drill are missing.
3. **A deployment on the real host**, with its own provider's disks and snapshots.
4. **A restoration drill like production**: its amount and kind of data, its people and credentials,
   and a second host.
5. **The security archive itself**: provisioned, with the separation described below, and tried.
6. **The backup store**: provisioned, with periods that were approved, and tried. The software for
   it is [built and tested](BACKUP_LIFECYCLE.md), and not used on a real host.

## An API serves only the database it was made for

Before it starts, the API compares the migrations it was built with to those applied, by name and
checksum. It stops, and names the migration, if one is missing, unknown, unfinished or different.
This holds in every deployment profile.

An API from before this gate does not ask. Migration `20261226120000_database_seal` renames the
column it finds sessions by, so it may start but signs nobody in. **Do not start one even so.**

The graph worker compares them too. `deploy.sh` does not replace that worker, so after a release
with a migration it does nothing until you build and start the one from the same release.

## An API serves only the current database

A backup is from before some people left, withdrew consent or had something erased. Restoring it
would undo that, and nothing inside it can tell. So a record is kept outside the host.

**The journal.** Database triggers write down every change that takes something away, in the same
transaction: sign-ins added, changed or removed, with their type and whether their address still
counts as verified; removed addresses, suspended accounts, memberships and roles that end or
shrink, and the sign-in each membership is bound to; where Witness writes to an account; closed
workspaces, withdrawn or superseded consent, participants' and evidence's visibility, restrictions
on knowledge, a community's own included, holds, and confirmed erasures. It holds ids, the identity
provider's ids, hashes and states. It holds no names, addresses or anything anybody wrote. Where an
account is written to is a hash made with that account's id, so the same address does not show
twice. Hashes of addresses can be guessed at, so it is all still confidential.

**The archive.** The API sends new entries every second, as numbered and signed segments, each with
the hash of the one before. Between changes it sends an empty one, so silence means something. A
segment's name can be taken only once. A database that finds its next number taken by something else
is an old copy, and closes until it is recovered.

**The checkpoint.** Somebody outside production reads the archive every hour, with a key of their
own, and signs which segment was the last. The service cannot make one, and neither can whoever
recovers it. None is made while the archive falls short in any way of what is described here, and
none is relied on then: a recovery looks at the store again itself, and at the lock on every
segment it reads.

**The gate.** Outside the `development` profile the API refuses to start, and refuses every request
but `/health` and `/ready` with `503 ACCESS_RESTRICTED`, unless the database is enrolled for this
environment, sealed since it was last restored, and confirmed by the archive within
`WITNESS_SECURITY_ARCHIVE_MAX_LAG_MINUTES` and since PostgreSQL last started. Background work and
the graph worker ask the same. If that cannot be checked, the answer is no. There is no override.

**So when the archive is down for longer than that, Witness is down.** It opens again by itself. The
founder accepted 15 minutes for the pilot (26 December 2026).

**The answer.** A change that takes something away has two moments. It is **in force** once the
database has it, and **final** once the archive has it too. After every request that may change
something the API looks whether the journal moved. If it did, it waits for the archive, for up to
eight seconds, and only then says that it was done. Otherwise it answers 503 with
`SECURITY_CHANGE_NOT_CONFIRMED`: in force, not final. The same request made again says so too,
until the archive has it. All of this is kept in the database, from before the change is made, so
every API instance says the same, and one that is lost in the middle leaves it for the others.
Meanwhile every answer has the header `X-Witness-Unconfirmed-Changes`, and every page says it.
Other work goes on.

To ask without starting anything: `node dist/operations/check-database.js`.

## Setting up the archive

Not provisioned, and not to be before the founder authorises it. The decision (26 December 2026) is
a dedicated AWS S3 archive, administered independently of production.

1. **An AWS account of its own**, with other administrators than production has, and MFA for each.
2. **One bucket**, with public access blocked, versioning, default encryption, and
   [Object Lock](https://docs.aws.amazon.com/AmazonS3/latest/userguide/object-lock.html) with
   default retention in **compliance** mode. In that mode nobody can delete a version early, the
   account's root user included, so a period that is too long cannot be undone.
3. **Retention** of at least the age of the oldest backup or disk snapshot anybody could still
   restore, plus the time a recovery takes. Set an end date for those first. The archive has to go
   back to the point where the restored backup was taken, not to the beginning.
4. **The service's credentials** may do `s3:PutObject` and `s3:GetObject` below
   `<environment>/`, and nothing else. Above all, nothing below `_checkpoints/`.
5. **A bucket policy** that denies `s3:PutObject` without `If-None-Match`
   ([how](https://docs.aws.amazon.com/AmazonS3/latest/userguide/conditional-writes-enforce.html)),
   and denies deletion to everyone. Without it the service's credentials could add a second version
   of a segment. That would not hide anything, but recovery would refuse until an administrator
   looked into it. The rehearsal does not have this policy.
6. **Recovery credentials**, kept by someone else, unused until they are needed:
   `s3:GetObject`, `s3:ListBucket`, `s3:ListBucketVersions`, `s3:GetBucketVersioning`,
   `s3:GetBucketObjectLockConfiguration`, `s3:GetEncryptionConfiguration` and
   `s3:GetObjectRetention`. The API refuses to start if it is given them.
7. **The keeper's credentials**, for [checkpoints](#checkpoints-every-hour): the same, and
   `s3:PutObject` below `_checkpoints/<environment>/`. They stay off the production host and away
   from whoever recovers it.
8. **Two signing keys** for each environment, made on different machines: the service's, and the
   keeper's. Production gets only the public half of the keeper's, as
   `WITNESS_SECURITY_ARCHIVE_CHECKPOINT_KEYS`. To replace the service's, add its old public key to
   `WITNESS_SECURITY_ARCHIVE_TRUSTED_KEYS`, and to replace the keeper's add the new one to the
   other, and leave the old ones there for as long as what they signed is kept.

   ```bash
   openssl genpkey -algorithm ed25519 -outform DER | base64 -w0 > private
   base64 -d private | openssl pkey -inform DER -pubout -outform DER | base64 -w0
   ```

The settings are in [`.env.example`](../../deployments/cloud-managed/.env.example).
`WITNESS_OPERATOR_ALERT_EMAIL` is needed too, and the mail server that Witness already uses.

**Sovereign deployments.** The `sovereign` profile, which the pilot file defaults to, refuses AWS.
There the archive, its checkpoints, their keeper and every backup stay inside the deployment's own
boundary, under that community's or institution's authority. Independent then means other
administrators, credentials and hardware than production has, not another country or company. Any
S3-compatible store will do that has versioning, Object Lock and conditional writes. Using AWS is a
deliberate choice of `hybrid` (ADR-0009), made by whoever has authority over the data. Alerts leave
the boundary if the mail server is outside it. They say which environment it is and what state it
is in, and nothing else.

### Checkpoints, every hour

The keeper runs this on a machine of their own. It needs no database. The days are those from step 3.

```bash
WITNESS_ENVIRONMENT_ID=<environment> \
  WITNESS_SECURITY_ARCHIVE_TRUSTED_KEYS=<the service's public key> \
  WITNESS_SECURITY_ARCHIVE_CHECKPOINT_SIGNING_KEY=<the keeper's private key> \
  WITNESS_SECURITY_ARCHIVE_INSPECTOR_ACCESS_KEY_ID=… \
  WITNESS_SECURITY_ARCHIVE_INSPECTOR_SECRET_ACCESS_KEY=… \
  node dist/operations/checkpoint-archive.js --retention-days <days>
```

with the archive's address, region, bucket and profile as production has them. It reads everything
since the last checkpoint, and signs a new one. It fails if a segment is missing, altered, written
over, unsigned or late, if the bucket or the lock on anything new in it is not as described here,
**and if the service has fallen silent**. In all but the last case it signs nothing. That last one
is how a host that is gone gets noticed, because it can send no alert itself. So whatever runs it
has to tell a person when it fails.

To keep backups for longer, change the bucket's retention first, wait for the next hourly check,
and then give it the new number. If something was stored while the lock was too short, the
archive's administrator has to extend the retention of those segments. Nobody can shorten one.

## When it closes

The address in `WITNESS_OPERATOR_ALERT_EMAIL` gets a message when the archive has been out of reach
for a minute, when Witness closes, and when it is open again, with a reminder every four hours in
between. People see a notice above every page, and are not asked to do anything.

1. **The archive cannot be reached.** Look at its provider's status, the network, and whether the
   credentials still work. Witness opens by itself. Do not restart the host or restore anything for
   it: what is not archived yet is only there.
2. **Witness is closed and the archive answers.** `node dist/operations/check-database.js` says
   why. An old copy of the database has to be [recovered](#recovering-after-any-restoration).
3. **People ask whether something they revoked, withdrew or erased is done.** While the notice is
   there: it is in force, and not final. Once it has gone, it is.

## Enrolling: once for each installation

This says "this is the database in use, and history starts here". Nothing can check that, so a
person confirms it, and it works only while the archive has nothing about this environment.

A new installation, after `prisma migrate deploy` and before the API first starts:

```bash
node dist/operations/enrol-database.js --describe
node dist/operations/enrol-database.js --in-use <lastActivity from above>
```

An installation that is already in use: set `WITNESS_FIRST_ENROLMENT=<environment>` for the one
deployment that brings this in, and remove it again. `deploy.sh` enrols the database it has just
seen the API answer from, and then takes the first backup that can be recovered.

An installation of PR 310 already has its database enrolled, and lacks only the identity provider.
The same setting enrols just that. One of PR 311 lacks nothing. `deploy.sh` says what is missing,
and stops before it changes anything if the setting is not there.

**Backups of a database from before its enrolment cannot be recovered with this**, and nothing here
opens them.

### Coming from PR 310 or 311

`deploy.sh` leaves no moment without a backup that can be recovered:

1. If Keycloak was never enrolled, it first makes sure that nothing changes there from now on:
   [the hold](IDENTITY_PROVIDER_RECOVERY.md#the-hold). People go on signing in, and cannot register
   or change a password.
2. Before it changes anything it backs up both databases, encrypted, and sends them. The API that is
   still running puts Witness's on record in the archive, also the older ones: they journal what
   this release's scripts write, although they do not know it. The restoration is
   [rehearsed](#at-every-deployment).
3. It migrates, and enrols what was not enrolled. What was journalled about earlier backups is taken
   into the new tables.
4. It backs up both again, into `migrated` in the same evidence folder, and rehearses the
   restoration of that one too. If something was enrolled, this happens before anybody is served,
   and a failure leaves the API stopped. Otherwise it happens afterwards, and a failure is recorded
   as `success_without_backup` while the release goes on serving.
5. Those are uploaded, and not yet verified. **Keep them and everything from before** until

   ```bash
   WITNESS_COMPOSE=1 bash scripts/ops/release-identity.sh <evidence folder>
   ```

   succeeds, or `confirm-backups.sh` if Keycloak had been enrolled before. It ends the hold,
   and needs [somebody outside production](BACKUP_LIFECYCLE.md#uploaded-is-not-verified) to have
   read them.

A backup of Witness from before the upgrade is recovered with **this** release: `restore.sh`,
`prisma migrate deploy`, `recover-database.js`. The release of PR 310 or 311 refuses that archive,
because it holds entries of a kind that it does not know. That is another reason not to go back to
it.

**Whenever the host is lost in between**, the newest backup of each that the archive knows is
enough. A Keycloak backup from under the hold can be restored before the enrolment and after it, because
nothing had changed since. One from before the hold can be restored only until the enrolment, which
is what an upgrade that failed needs.

## Recovering: after any restoration

The same for a backup, a disk or volume snapshot, and a copy on another server.

1. Stop the API, the graph worker and everything else that uses the database. Keep the damaged one.
2. If it can still be read, send what the archive may not have:
   `node dist/operations/ship-journal.js`, against the damaged database.
3. Restore. For a backup, ask the keeper for a checkpoint that is newer than it, [bring it
   back](BACKUP_LIFECYCLE.md#bringing-one-back) from the store, and then run `scripts/ops/restore.sh
<backup> <private key>` with the recovery credentials. It decrypts nothing before the archive has
   vouched for the file, and refuses while anything is connected.
4. Run `prisma migrate deploy` with the release that will serve it.
5. Ask the keeper of the archive for a last checkpoint, also if there was one for step 3:

   ```bash
   node dist/operations/checkpoint-archive.js --retention-days <days> --service-stopped
   ```

   It fails until nothing has reached the archive for longer than the service would have gone on
   answering without, 15 minutes with the usual setting. **Nobody has to say when the service
   stopped, and nobody can.** The archive's own clock shows it.

6. Recover, with the recovery credentials set for these commands only, and never in `.env`:

   ```bash
   node dist/operations/recover-database.js
   ```

7. [Reconcile the identity provider](IDENTITY_PROVIDER_RECOVERY.md#recovering). Nobody can sign in
   before that, whether or not its own database was restored.
8. [Compare the stored files](STORED_FILE_RECOVERY.md#bringing-files-back) to the database, and bring
   back those that are gone.
9. Start that release. Check `/ready`, then sign in and open one session.
10. [Rebuild the graph](KNOWLEDGE_GRAPH_PRODUCTION_RUNBOOK.md#rebuild-first-disaster-recovery), if
    there is one. Until then the API refuses to read it, because it may show what was erased.
11. Tell administrators to send again the invitations they still mean, and tell everyone to sign in.

It is one transaction, and is written to the audit history as `database.restored`, with an entry for
each change. It:

- signs everyone out, and ends links for joining a session or recording to it;
- applies again every change in the journal since the backup, and repeats confirmed erasures;
- revokes **every** invitation still waiting, whoever sent it.

It only takes away. It never adds a sign-in, and never moves one or a personal workspace to another
account.

**Sign-ins** come back with no more than they had. One that an organisation had provided by then is
a work one, and an address that no longer counted as verified still does not. A membership stays
bound to the sign-in it was given to. If the person had a personal sign-in and the backup is from
before it, none is left. Their work sign-ins do not take its place: they reach the work they were
given, and not the personal workspace, nor adding or choosing another personal sign-in. The result
counts them as `personalSignInsLost`. **There is no way back for them yet.** It waits for
staff-assisted recovery.

**Where Witness writes to** is as each person last chose it, if one of their sign-ins still has that
address. If none has, nobody can tell what it was, and Witness sends that account nothing at all
until they choose again, except notices to the verified address of their own personal sign-in. It
never falls back to an address in the backup that they had replaced. Someone whose personal sign-in
was lost cannot choose yet either. An invitation to a workspace still goes to the address that
whoever sends it types in. The result counts these accounts as `notificationsWithheld`.

**Roles** are compared by what they permit in that scope, never by rank. The person gets the one
that permits only what the other does too. If each permits something the other does not, they get
neither, and an administrator has to assign one. The audit history has both, with `withheld:
review`, and the result counts them as `rolesWithheld`. So an organisation's administrator who was
made a contributor after the backup comes back without a role in it.

**It refuses, and the database stays closed**, if the archive has no record of the backup that
`restore.sh` restored, if a segment or entry is missing, altered, unsigned, written over or from
another environment, or if the last checkpoint is missing, damaged, signed by anybody else, not of
the very last segment, or too early to show that the service had closed, or if the archive is not
protected now, or a segment was not locked when that checkpoint was made. There is no option to go
on without. Someone has to find what is missing: another version in the archive, or the damaged
database itself. If the archive is truly lost, so is the way to open an old backup, and what to do
is a decision for the founder and a change to this software.

The keeper's own check finds a last segment that went missing after an earlier checkpoint. One that
never arrived was never confirmed to anybody.

## At every deployment

`scripts/pilot/deploy.sh` does this between taking its backup and changing anything:

1. It restores that backup into a separate database, applies the release's migrations, checks that
   the API would refuse it, and recovers it with an archive made for the occasion. It never uses
   the real one, which it has no right to read.
2. It asks the image it would fall back to whether it could serve the result. An older image cannot
   after a new migration, so such a release needs an approved recovery manifest with the same
   migrations.
3. It drops the copy. If any of this fails, it stops, with production running as it was.

Only then does it stop the API, migrate, check the database and start the new API. Then it takes and
rehearses [a backup of the migrated database](#coming-from-pr-310-or-311). If the migration
or that check fails, the API stays stopped. Correct the release and deploy it. Do not start the old
one.

The copy needs as much free space as the database, and is on the same server for as long as the
rehearsal takes.

## The rehearsal

`scripts/release/rehearse_recovery.py` runs on GitHub with the images that would be released, before
they are kept. It needs only Docker, and removes what it made. It uses the pilot's own Compose file,
`backup.sh` and `deploy.sh`, PostgreSQL, Neo4j and the graph worker, and an S3 store with
versioning, Object Lock and encryption, where the service, the recovery, the keeper and the
administrator have separate rights.

It installs Witness, deploys a release, copies the disk, then removes a sign-in, reduces a role,
revokes a membership, restricts knowledge and erases a session. Then it stops the archive, withdraws
a consent, and sees that nobody is told that it is final. It tries to change the archive, tries to
restore a forged backup, restores the real one, tries to recover too early, and with segments
missing, cut off, altered and written over, recovers properly, puts the old disk back, and recovers
that. Last, it revokes a membership, withdraws a consent and erases a session, kills the API and
PostgreSQL as soon as it has the answers, deletes the volume, and finds all three in force after
recovering an earlier backup.

What it does not have: AWS, the bucket policy from step 5, a local model
(something answers in its place), real data or its size, a second host, and an older
release to come from. The images are pulled from the machine's own store, not from the registry.

## Limits

- **What nobody was told is final may be lost** with the host: at most what was done within the
  allowed lag, while the archive could not be reached. Whoever did it was told so. Step 2 of
  recovering is the remedy. Changes that no person asked for at that moment, such as one by a
  background job, have nobody to tell.
- **Notices by email do not wait for the archive.** The one to an owner whose sign-ins changed says
  that something changed, and not that it is final.
- **Revoked invitations and joining, recording and sign-in sessions are not journalled**, and
  so are answered at once. A recovery ends every one of them, revoked or not.
- **The signing key is on the production host.** Someone who takes that over can send false entries.
  They cannot change or remove earlier ones. The keeper's check would not notice false ones.
- **The triggers are in the database.** Someone with its owner's password can switch them off.
- **Only what takes something away is repeated.** Whatever was added since the backup is gone:
  content, accounts, sign-ins, roles. Someone who has no sign-in left is locked out. The result
  counts them.
- **Ordinary deletions are not repeated**, such as an agenda item someone removed. Confirmed
  erasures are.
- **Stored files are checked by [a command of their own](STORED_FILE_RECOVERY.md#bringing-files-back).**
  An erasure that is repeated asks again for its files to be removed, and the recovery of the files
  removes them also where the backup had neither. **Until that command succeeds the recovery is not
  finished**, and Witness says so of each file.
- **The identity provider is restored separately**, and signing in stays closed until it was
  [reconciled](IDENTITY_PROVIDER_RECOVERY.md) with what is recovered here.
- **Time comes from the servers.** The gate trusts the database server's clock, and a recovery
  trusts the archive's.
- **Two people asking for the very same change** while the archive is out of reach get the same
  answer, also if the second had nothing left to change.
- **Whether the archive can be reached is each API instance's own finding**, so each one sends its
  own alert.
- **The keeper is trusted.** Whoever has the keeper's key and can also remove segments could hide
  some. Object Lock is what stops the second.
