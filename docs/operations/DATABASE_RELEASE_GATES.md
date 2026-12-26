# Database release gates

**Status:** Built and rehearsed on disposable containers; not used in production

**Owner:** Witness Platform Operations

Conditions for every production release. None can be waived by leaving a setting out. Meeting them
authorises nothing: a deployment, a production migration, a restoration and any cloud infrastructure
each still need the founder's authorisation.

## What is done, tested and outstanding

"GitHub" means a check that every pull request must pass. "Rehearsal" means
`scripts/release/rehearse_recovery.py`, which is one of them.

| Safeguard                                                                 | Implemented | Tested by                                                      | Outstanding before production                                              |
| ------------------------------------------------------------------------- | ----------- | -------------------------------------------------------------- | -------------------------------------------------------------------------- |
| An API serves only a database with exactly its own migrations             | Yes         | GitHub: `restoration.live.test.ts`; rehearsal                  | None known                                                                 |
| Changes that take something away are journalled as they are made          | Yes         | GitHub: a test that covers every kind                          | A new column of that sort needs a trigger and a handler                    |
| The journal is numbered, chained, signed and bound to one environment     | Yes         | GitHub: `evidence.test.ts`; rehearsal                          | A signing key made and kept by whoever is chosen for it                    |
| It is sent to an archive that the service cannot change or delete from    | The service | Rehearsal, with an S3-compatible store and Object Lock         | **The AWS account, bucket, policies and people.** Never tried against AWS  |
| Old copies are recognised, disk snapshots included                        | Yes         | GitHub, with copied databases; rehearsal, with a copied volume | A snapshot by the actual hosting provider                                  |
| Nothing is served without the archive's confirmation                      | Yes         | GitHub; rehearsal, with the archive stopped                    | An alert to a person. Only logs and `/ready` say so now                    |
| The API, background work and graph worker all enforce this                | Yes         | GitHub; rehearsal                                              | None known                                                                 |
| Recovery needs the whole record, and repeats what it says                 | Yes         | GitHub; rehearsal                                              | A drill with a copy of real data, by the people who would do it            |
| First enrolment is separate, and cannot stand in for recovery             | Yes         | GitHub; rehearsal                                              | Enrolling production, once. As a part of `deploy.sh`: with a stand-in only |
| `deploy.sh` rehearses restoring its own backup before it changes anything | Yes         | Rehearsal, with the real script and images                     | A run on the production host                                               |
| Backups, and how long they are kept                                       | Partly      | `backup.sh`, in the rehearsal                                  | Off-host, encrypted backups with an end date (R-20)                        |
| The identity provider and stored files are recovered too                  | No          | No                                                             | Their own backup, restoration and drill                                    |
| Staff-assisted recovery                                                   | No          | No                                                             | Deferred by the founder, until it has a governance policy                  |

## An API serves only the database it was made for

Before it starts, the API compares the migrations it was built with to those applied, by name and
checksum. It stops, and names the migration, if one is missing, unknown, unfinished or different.
This holds in every deployment profile.

An API from before this gate does not ask. Migration `20261226120000_database_seal` renames the
column it finds sessions by, so it may start but signs nobody in. **Do not start one even so.**

The graph worker compares them too. `deploy.sh` does not replace that worker, so after a release with
a migration it does nothing until you build and start the one from the same release.

## An API serves only the current database

A backup is from before some people left, withdrew consent or had something erased. Restoring it would
undo that, and nothing inside it can tell. So a record is kept outside the host.

**The journal.** Database triggers write down every change that takes something away, in the same
transaction: removed sign-ins and addresses, suspended accounts, memberships and roles that end or
shrink, closed workspaces, withdrawn or superseded consent, participants' and evidence's visibility,
restrictions on knowledge, a community's own included, holds, and confirmed erasures. It holds ids,
hashes and states. It holds no names, addresses or anything anybody wrote. Hashes of addresses can be
guessed at, so it is still confidential.

**The archive.** The API sends new entries every second, as numbered and signed segments, each with
the hash of the one before. Between changes it sends an empty one, so silence means something. A
segment's name can be taken only once. A database that finds its next number taken by something else
is an old copy, and closes until it is recovered.

**The gate.** Outside the `development` profile the API refuses to start, and refuses every request
but `/health` and `/ready` with `503 ACCESS_RESTRICTED`, unless the database is enrolled for this
environment, sealed since it was last restored, and confirmed by the archive within
`WITNESS_SECURITY_ARCHIVE_MAX_LAG_MINUTES` and since PostgreSQL last started. Background work and the
graph worker ask the same. If that cannot be checked, the answer is no. There is no override.

**So when the archive is down for longer than that, Witness is down.** It opens again by itself.

To ask without starting anything: `node dist/operations/check-database.js`.

## Setting up the archive

Not provisioned, and not to be before the founder authorises it. The decision (26 December 2026) is
a dedicated AWS S3 archive, administered independently of production.

1. **An AWS account of its own**, with other administrators than production has, and MFA for each.
2. **One bucket**, with public access blocked, versioning, default encryption, and
   [Object Lock](https://docs.aws.amazon.com/AmazonS3/latest/userguide/object-lock.html) with default
   retention in **compliance** mode. In that mode nobody can delete a version early, the account's
   root user included, so a period that is too long cannot be undone.
3. **Retention** of at least the age of the oldest backup or disk snapshot anybody could still restore,
   plus the time a recovery takes. Set an end date for those first. The archive has to go back to the
   point where the restored backup was taken, not to the beginning.
4. **The service's credentials** may do `s3:PutObject` and `s3:GetObject` below
   `<environment>/`, and nothing else.
5. **A bucket policy** that denies `s3:PutObject` without `If-None-Match`
   ([how](https://docs.aws.amazon.com/AmazonS3/latest/userguide/conditional-writes-enforce.html)),
   and denies deletion to everyone. Without it the service's credentials could add a second version
   of a segment. That would not hide anything, but recovery would refuse until an administrator
   looked into it. The rehearsal does not have this policy.
6. **Recovery credentials**, kept by someone else, unused until they are needed:
   `s3:GetObject`, `s3:ListBucket`, `s3:ListBucketVersions`, `s3:GetBucketVersioning`,
   `s3:GetBucketObjectLockConfiguration` and `s3:GetEncryptionConfiguration`.
   The API refuses to start if it is given them.
7. **A signing key** for each environment. To replace it, add the old public key to
   `WITNESS_SECURITY_ARCHIVE_TRUSTED_KEYS` and leave it there for as long as its segments are kept.

   ```bash
   openssl genpkey -algorithm ed25519 -outform DER | base64 -w0
   ```

The settings are in [`.env.example`](../../deployments/cloud-managed/.env.example). The `sovereign`
profile, which the pilot file defaults to, refuses AWS. It needs an S3-compatible store inside its own
boundary, or a deliberate choice of `hybrid` (ADR-0009). Any store will do that has versioning, Object
Lock and conditional writes.

Each week, whoever administers the archive runs this, away from the production host, with the
recovery credentials and the number of days from step 3:

```bash
node dist/operations/verify-archive.js --retention-days <days>
```

It reads everything, and fails if a segment is missing, altered, written over, unsigned or late, or
if the bucket is not as described here.

## Enrolling: once for each installation

This says "this is the database in use, and history starts here". Nothing can check that, so a person
confirms it, and it works only while the archive has nothing about this environment.

A new installation, after `prisma migrate deploy` and before the API first starts:

```bash
node dist/operations/enrol-database.js --describe
node dist/operations/enrol-database.js --in-use <lastActivity from above>
```

An installation that is already in use: set `WITNESS_FIRST_ENROLMENT=<environment>` for the one
deployment that brings this in, and remove it again. `deploy.sh` enrols the database it has just
seen the API answer from, and then takes the first backup that can be recovered.

**Backups from before enrolment cannot be recovered with this**, and nothing here opens them.

## Recovering: after any restoration

The same for a backup, a disk or volume snapshot, and a copy on another server.

1. Stop the API, the graph worker and everything else that uses the database. Keep the damaged one.
2. If it can still be read, send what the archive may not have:
   `node dist/operations/ship-journal.js`, against the damaged database.
3. Note when the service last answered anybody. If unsure, take the later time.
4. Restore. For a backup, `scripts/ops/restore.sh <backup>`. It refuses while anything is connected.
5. Run `prisma migrate deploy` with the release that will serve it.
6. Recover, with the recovery credentials set for this one command, and never in `.env`:

   ```bash
   node dist/operations/recover-database.js --stopped-at <time>
   ```

7. Start that release. Check `/ready`, then sign in and open one session.
8. [Rebuild the graph](KNOWLEDGE_GRAPH_PRODUCTION_RUNBOOK.md#rebuild-first-disaster-recovery), if there
   is one. Until then the API refuses to read it, because it may show what was erased.
9. Tell administrators to send again the invitations they still mean, and tell everyone to sign in.

It is one transaction, and is written to the audit history as `database.restored`, with an entry for
each change. It:

- signs everyone out, and ends links for joining a session or recording to it;
- applies again every change in the journal since the backup, and repeats confirmed erasures;
- revokes **every** invitation still waiting, whoever sent it.

It only takes away. It never adds a sign-in, and never moves one or a personal workspace to another
account.

**It refuses, and the database stays closed**, if a segment or entry is missing, altered, unsigned,
written over or from another environment, or if the archive ends more than the allowed lag before the
service stopped. There is no option to go on without. Someone has to find what is missing: another
version in the archive, or the damaged database itself. If the archive is truly lost, so is the way
to open an old backup, and what to do is a decision for the founder and a change to this software.

## At every deployment

`scripts/pilot/deploy.sh` does this between taking its backup and changing anything:

1. It restores that backup into a separate database, applies the release's migrations, checks that the
   API would refuse it, and recovers it with an archive made for the occasion. It never uses the real
   one, which it has no right to read.
2. It asks the image it would fall back to whether it could serve the result. An older image cannot
   after a new migration, so such a release needs an approved recovery manifest with the same
   migrations.
3. It drops the copy. If any of this fails, it stops, with production running as it was.

Only then does it stop the API, migrate, check the database and start the new API. If the migration
or that check fails, the API stays stopped. Correct the release and deploy it. Do not start the old
one.

The copy needs as much free space as the database, and is on the same server for as long as the
rehearsal takes.

## The rehearsal

`scripts/release/rehearse_recovery.py` runs on GitHub with the images that would be released, before
they are kept. It needs only Docker, and removes what it made. It uses the pilot's own Compose file,
`backup.sh` and `deploy.sh`, PostgreSQL, Neo4j and the graph worker, and an S3 store with versioning,
Object Lock and encryption, where the service, the recovery and the administrator have separate rights.

It installs Witness, deploys a release, copies the disk, then removes a sign-in, reduces a role,
revokes a membership, withdraws a consent, restricts knowledge and erases a session. Then it stops the
archive, tries to change it, restores the backup, tries to recover with segments missing, cut off,
altered and written over, recovers properly, puts the old disk back, and recovers that.

What it does not have: AWS, the bucket policy from step 5, a real identity provider or local model
(something answers in their place), stored files, real data or its size, a second host, and an older
release to come from. The images are pulled from the machine's own store, not from the registry.

## Limits

- **The last moments may be lost.** What is committed but not yet sent when a host is destroyed is
  gone, and nothing can say so. That is about a second in normal running, and at most the allowed lag
  when the archive cannot be reached. Step 2 of recovering is the only remedy.
- **The signing key is on the production host.** Someone who takes that over can send false entries.
  They cannot change or remove earlier ones. The `verify-archive` check would not notice false ones.
- **The triggers are in the database.** Someone with its owner's password can switch them off.
- **Only what takes something away is repeated.** Whatever was added since the backup is gone: content,
  accounts, sign-ins, roles. Someone who has no sign-in left is locked out. The result counts them.
- **Ordinary deletions are not repeated**, such as an agenda item someone removed. Confirmed erasures
  are.
- **Stored files are not checked.** An erasure that is repeated asks again for its files to be removed.
- **The identity provider is restored separately.** If its own backup brings an old account back,
  Witness still refuses it, because the identity is retired here.
- **Time comes from the servers.** The gate trusts the database server's clock, and a recovery trusts
  what the operator says of when the service stopped.
