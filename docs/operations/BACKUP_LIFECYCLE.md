# Backup lifecycle

**Status:** Encryption, sending, checking and fetching are built, and tested on disposable machines.
The store is not provisioned, and nothing here is used in production. The periods are provisional until
the legal and data governance review

**Owner:** Witness Platform Operations

How encrypted backups of the databases leave the production host, how long each copy is kept, and how
one comes back. Nothing here authorises buying storage, switching on a retention that cannot be undone,
a deployment, or a restoration in production. Each needs the founder's authorisation.

## What is done, tested and outstanding

"GitHub" means a check that every pull request must pass. "Rehearsal" is
`scripts/release/rehearse_recovery.py`, which is one of them, with a real S3-compatible store (MinIO).

| Safeguard                                                                         | Implemented                    | Tested by                                                                                                 | Outstanding before production                           |
| --------------------------------------------------------------------------------- | ------------------------------ | --------------------------------------------------------------------------------------------------------- | ------------------------------------------------------- |
| Backups of both databases are never written to a disk unencrypted                 | Yes                            | GitHub: `restoration.live.test.ts`, `identity-recovery.live.test.ts`, `deploy.test.py`; rehearsal         | A real certificate, and somebody else who keeps its key |
| Anything that is not encrypted is refused before it is sent                       | Yes                            | GitHub: `backup-store.test.ts`, `backups.live.test.ts`                                                    | None known                                              |
| Each one leaves the host, whole or not at all, and a release stops if it does not | Yes                            | GitHub: the same, with a line that breaks and a store that refuses; `deploy.test.py`; rehearsal           | **The store itself.** Never tried against AWS           |
| The production host can add a backup, and not list, read, change or delete one    | The software needs no more     | Rehearsal, with separate rights for each                                                                  | The account, the policies and the people                |
| Nobody can remove one before its time                                             | Checked, and set by the store  | Rehearsal, also as the store's administrator; GitHub, with locks that are missing, short or can be lifted | The periods, approved                                   |
| Each one ends                                                                     | Checked, and done by the store | GitHub: with a bucket that ends nothing, and a backup that stayed. No real one has been waited for        | The same                                                |
| Only a backup that is on record in the security archive is recovered              | Yes                            | GitHub: one that somebody else encrypted for the right key is refused                                     | The security archive                                    |
| A lost host is recovered from the store alone                                     | Yes                            | Rehearsal: database, volume and local backups deleted, both backups fetched, restored and recovered       | A drill on a second host, with a real amount of data    |
| Somebody outside production checks every day                                      | The command                    | GitHub; rehearsal                                                                                         | Somebody to run it, and a way for it to reach them      |
| The operator is told when no backup has left the host for 26 hours                | Yes                            | GitHub, without a mail server                                                                             | A real address, and a message received                  |
| Stored files                                                                      | No                             | No                                                                                                        | Its own milestone                                       |

## What is kept, and for how long

| Copy             | Taken                                    | Kept               | At most, at one time            |
| ---------------- | ---------------------------------------- | ------------------ | ------------------------------- |
| Daily            | Every night, and before every deployment | 30 days            | 30, and one for each deployment |
| Weekly           | The first of the week, from Sunday       | 90 days            | 13                              |
| Monthly          | The first of the month                   | 12 months          | 12                              |
| Security archive | All the time                             | At least 13 months | Everything in that time         |

These are proposed. No period is in the software: each is what its bucket is set to, and the daily
check is told what was agreed. A store removes a backup up to seven days after its period, which the
check allows.

A weekly or monthly copy is a daily one that is stored again to be kept longer, not another dump. If
Sunday's is missed, Monday's takes its place. Anything done since the
last night's backup, up to a day of work, is lost with the host. Revocations, withdrawals and erasures
are not: they are in the security archive.

## The security archive outlives every backup

A backup can be recovered only while the archive still has everything since it was taken. So:

- the archive is kept for the longest time any backup is, and at least a month more, for the recovery
  itself: 13 months, set as **400 days**;
- **every** copy counts: disk snapshots at the hosting provider, copies on somebody's laptop, one kept
  for a dispute. If one is to be kept longer, the archive's period is made longer first;
- it is made shorter only after the last backup from before the change has ended;
- its keys, the service's old ones and the keeper's, stay trusted for the same time;
- every release must still read archive entries, and migrate backups, that are 13 months old.

The keeper's hourly check gets the same number, `--retention-days 400`, and fails if the archive's own
setting is below it. It cannot know about a backup nobody told the keeper of.

## Encryption

1. A backup is encrypted on the host, before it is written to a disk or sent anywhere, with a
   **public** key. The host never has the private one, so taking over the host opens no old backup.
2. The private key is kept offline in two places, by two people, neither of whom runs production
   alone. Losing it loses every backup.
3. A new key pair every year. The old private key is destroyed when the last backup made with it ends.
4. The storage encrypts as well. That protects its disks. It does not replace the first point.
5. The checksum is of the encrypted file, so that it can be checked without the key.

It is AES-256-GCM in the CMS format, so any OpenSSL from 3.0 opens it. One that was altered fails
at its
end, and nothing of it is kept then.

`scripts/pilot/deploy.sh` cannot decrypt what it has just made, so the same dump goes two ways at once:
to be encrypted, and into the copy that the rehearsal uses. Neither is a file.

Whoever has the certificate can encrypt, so a backup that opens with the right key proves nothing about
who made it. Its checksum is therefore written into the database, and so into the security archive.
`restore.sh` notes which file it restored, and `recover-database.js` refuses one that the archive does
not know.

## Where they are

- Not on the production host, and not in the security archive's account. Three parties, so that no one
  of them can both restore an old state and hide that it is old.
- The production host may add a backup, and may not read, change or delete one. Each is locked against
  deletion for its period, and removed by the storage when it ends.
- A copy also stays on the host for `WITNESS_BACKUP_LOCAL_DAYS`, 7 unless it is set, and at most
  30. It
  is removed only once the store has it. What could not be sent stays, and is sent the next time.
- In a `sovereign` deployment all of it is inside that deployment's boundary (ADR-0009). Copies
  elsewhere, encrypted ones included, are for whoever has authority over the data to decide. The
  software refuses AWS there. It cannot tell where any other address is.

## Setting it up

Not provisioned, and not to be before the founder authorises it.

1. **An account of its own**, with neither production's administrators nor the archive's, and MFA for
   each.
2. **Three buckets**, `<name>-daily`, `<name>-weekly` and `<name>-monthly`, because a bucket has one
   default retention. Each with public access blocked, versioning, default encryption, and Object Lock
   with that period as default retention in **compliance** mode. In that mode nobody can delete a
   version early, the account's root user included, so **a period that is too long cannot be undone**.
   Try it with one day first.
3. **A lifecycle rule** in each, for the whole bucket: expire current versions one day after the period,
   delete noncurrent ones a day later, and abort incomplete uploads after a day.
4. **The host's credentials** may do `s3:PutObject` and `s3:AbortMultipartUpload` below
   `<environment>/`, and nothing else.
5. **A bucket policy** that denies `s3:PutObject` without `If-None-Match`, except for the parts of an
   upload, and denies deletion to everyone
   ([how](https://docs.aws.amazon.com/AmazonS3/latest/userguide/conditional-writes-enforce.html)).
   The rehearsal does not have it. Without it the host's credentials could store another version
   over a
   backup. The first one would still be there, and is the one that is fetched.
6. **The reader's credentials**, for the daily check and for a recovery: `s3:GetObject`,
   `s3:GetObjectVersion`, `s3:GetObjectRetention`, `s3:ListBucket`, `s3:ListBucketVersions`,
   `s3:GetBucketVersioning`, `s3:GetBucketObjectLockConfiguration`, `s3:GetEncryptionConfiguration`
   and
   `s3:GetLifecycleConfiguration`. Never on the production host. They open nothing without the private
   key.
7. **The certificate**, as in
   [identity provider recovery](IDENTITY_PROVIDER_RECOVERY.md#setting-it-up). Both databases use the
   same one.
8. **The settings**, `WITNESS_BACKUP_CERTIFICATE` and `WITNESS_BACKUP_STORE_…`, as in
   [`.env.example`](../../deployments/cloud-managed/.env.example). The API refuses to start if it is
   given the credentials itself. Only the `backup-store` service gets them, for one command at a time.

Cloudflare R2 has neither versioning nor Object Lock of this kind, so it does not do for this.

## Every night, and every day

On the host, from [its crontab](PILOT_OPERATIONS.md#backup): `scripts/pilot/backup.sh`. It backs up
both
databases, sends both, and waits until the security archive has them on record. It fails if any of that
did not happen.

On a machine of whoever looks after the backups, once a day, with the reader's credentials and no key:

```bash
WITNESS_ENVIRONMENT_ID=<environment> \
  WITNESS_BACKUP_STORE_READER_ACCESS_KEY_ID=… \
  WITNESS_BACKUP_STORE_READER_SECRET_ACCESS_KEY=… \
  node dist/operations/inspect-backups.js --daily-days 30 --weekly-days 90 --monthly-days 365
```

with the store's address, region, bucket name and profile as production has them. It reads what arrived
that day to its end, and fails if it is damaged or not encrypted; if either database has no backup from
the last 26 hours; if one was written over, marked as deleted early, or is not locked for its
period; if
one should have ended and is still there; or if a bucket is not set as described here. **A host
that is
gone can tell nobody, so whatever runs this has to tell a person when it fails.**

## When it fails

`WITNESS_OPERATOR_ALERT_EMAIL` gets a message when either database has had no backup leave the host
for
26 hours, every four hours while it lasts, and once when it is over. Witness goes on answering.

1. **"did not reach the … backups".** The line above says what the store answered. The backup is still
   on the host. Run `scripts/pilot/backup.sh` again, or wait for the next night.
2. **"the security archive has no record of them yet".** The backups are off the host. They can be
   recovered once the API has reached the archive, which it does by itself.
3. **"must be the file of a certificate that is still valid".** Backups stop when it runs out,
   after 30
   days of warnings. Make a new pair, and keep the old key for as long as any backup made for it.
4. **Nothing was said.** Look whether the crontab ran at all.

## Bringing one back

For a recovery or a drill, on the host that is to serve it, with the reader's credentials and the private
key brought for this and taken away again afterwards. A new host needs the release's image, its `.env`,
and `WITNESS_BACKUP_IMAGE` naming that image.

```bash
export WITNESS_COMPOSE=1
export WITNESS_BACKUP_STORE_READER_ACCESS_KEY_ID=… WITNESS_BACKUP_STORE_READER_SECRET_ACCESS_KEY=…
scripts/ops/fetch-backup.sh --list
scripts/ops/fetch-backup.sh daily <witness-….dump.cms> <folder>
scripts/ops/fetch-backup.sh daily <keycloak-….dump.cms> <folder>
scripts/ops/restore.sh <folder>/<witness-….dump.cms> <private key>
```

Then go on with [recovering the database](DATABASE_RELEASE_GATES.md#recovering-after-any-restoration),
and after it with [the identity provider](IDENTITY_PROVIDER_RECOVERY.md#recovering). Neither is served
before that.

## What ends, and what somebody can be told

Something that was erased stays in backups from before, encrypted, for up to 12 months. A recovery
erases it again before anybody can sign in. Whether 12 months is acceptable for participants' data
under the law and the agreements that apply is not established here, and **needs legal advice before
real participant data**. The privacy information has to say it.

## Showing that it works

- Every day: [the check](#every-night-and-every-day).
- Every quarter: one daily and one monthly copy, taken from the storage, decrypted, restored on another
  host and recovered in full ([how](DATABASE_RELEASE_GATES.md#recovering-after-any-restoration)), with
  the time it took written down. Nobody has done this yet. It belongs to the recovery rehearsals.
- Every quarter: a list of every copy that exists, against the table above.

## Limits

- **Up to a day of work is lost with the host**, as above.
- **The private key is the only way in.** If it is lost, so is every backup made for it. If it is taken
  together with the reader's credentials, everything in them can be read, for as long as they are
  locked. Nothing here can take a copy back.
- **Whoever takes over the host** reads the live database, whatever is encrypted here. They could also
  store false backups and put them on record. They cannot read, change or remove the ones from before.
- **A backup is not tried out when it is made**, except before a deployment. That it was read to
  its end
  is checked on the host, and that it arrived whole is checked daily. That it can be decrypted and
  recovered is only shown by a drill, because nobody here has the key.
- **Restored by hand, with `pg_restore` or from a disk snapshot, a copy leaves no note of the
  file**, so
  nothing asks whether it is on record. Everything else about recovering still applies.
- **The hosting provider's own snapshots are not encrypted by this**, and count as copies.
- **Backups from before this are refused**, and `backup-status.sh` reports them. Delete them once
  you are
  sure that you do not need them.
- **The largest tried was 150 MB.** Larger ones are sent in parts of 64 MiB, which S3 allows up to about
  600 GB. How long a real one takes is not known.

## The other two systems

The identity provider's database goes the same way, and has
[its own way back](IDENTITY_PROVIDER_RECOVERY.md). For stored files nothing exists. That still
[blocks a production release](DATABASE_RELEASE_GATES.md#what-blocks-a-production-release).

## To decide before it is provisioned

1. Whether the monthly copies are needed for 12 months, given what they keep of erased content.
2. Who keeps the private keys, and who keeps the security archive.
3. Where the backups go, for the pilot and for a sovereign deployment, and what that costs. No price
   has been worked out.
