# Backup lifecycle

**Status:** Encryption, sending, checking and fetching are built, and tested on disposable machines.
The store is not provisioned, and nothing here is used in production. The periods are provisional
until the legal and data governance review

**Owner:** Witness Platform Operations

How encrypted backups of the databases leave the production host, how long each copy is kept, and
how one comes back. Nothing here authorises buying storage, switching on a retention that cannot be
undone, a deployment, or a restoration in production. Each needs the founder's authorisation.

## What is done, tested and outstanding

"GitHub" means a check that every pull request must pass. "Rehearsal" is
`scripts/release/rehearse_recovery.py`, which is one of them, with a real S3-compatible store
(MinIO).

| Safeguard                                                                                             | Implemented                    | Tested by                                                                                                                                     | Outstanding before production                            |
| ----------------------------------------------------------------------------------------------------- | ------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------- |
| Backups of both databases are never written to a disk unencrypted                                     | Yes                            | GitHub: `restoration.live.test.ts`, `identity-recovery.live.test.ts`, `deploy.test.py`; rehearsal                                             | A real certificate, and somebody else who keeps its key  |
| Anything that is not encrypted is refused before it is sent                                           | Yes                            | GitHub: `backup-store.test.ts`, `backups.live.test.ts`                                                                                        | None known                                               |
| Each one leaves the host, whole or not at all, and a release stops if it does not                     | Yes                            | GitHub: the same, with a line that breaks and a store that refuses; `deploy.test.py`; rehearsal                                               | **The store itself.** Never tried against AWS            |
| The production host can add a backup and read receipts, and not list, read, change or delete a backup | The software needs no more     | Rehearsal, with separate rights for each                                                                                                      | The account, the policies and the people                 |
| Nobody can remove one before its time                                                                 | Checked, and set by the store  | Rehearsal, also as the store's administrator; GitHub, with locks that are missing, short or can be lifted                                     | The periods, approved                                    |
| Each one ends                                                                                         | Checked, and done by the store | GitHub: with a bucket that ends nothing, and a backup that stayed. No real one has been waited for                                            | The same                                                 |
| A backup of Witness is checked against the security archive before anything of it is decrypted or run | Yes                            | GitHub: forged, altered and unknown ones, and an archive that cannot vouch, each leave the database untouched; rehearsal, with a forged one   | The security archive                                     |
| That a backup arrived is not taken for proof that it can be used                                      | Yes                            | GitHub: something else already under its name, a receipt that is forged, for another backup or from the host; rehearsal, with separate rights | Somebody to verify them, with their own key              |
| Each backup names the certificate it was encrypted for, and older keys still open older backups       | Yes                            | GitHub: two certificates, a wrong key, a key with a passphrase                                                                                | A first change of keys, done by the people who keep them |
| An installation of PR 310 or 311 can take this in without a gap                                       | Yes                            | GitHub: `restoration.live.test.ts` from both schemas, `deploy.test.py`. The PR 310 release itself was upgraded by hand on 27 December 2026    | A run on the production host                             |
| A lost host is recovered from the store alone                                                         | Yes                            | Rehearsal: database, volume and local backups deleted, both backups fetched, restored and recovered                                           | A drill on a second host, with a real amount of data     |
| Somebody outside production checks every day                                                          | The command                    | GitHub; rehearsal                                                                                                                             | Somebody to run it, and a way for it to reach them       |
| The operator is told when no backup has left the host for 26 hours, or none was verified for 52       | Yes                            | GitHub, without a mail server                                                                                                                 | A real address, and a message received                   |
| Stored files                                                                                          | [Yes](STORED_FILE_RECOVERY.md) | GitHub; rehearsal                                                                                                                             | The same store, and approved periods                     |

## What was decided

By the founder, on 27 December 2026:

- The store is S3-compatible, and administered independently of production.
- Where data may be, and under whose authority, stays a setting of each deployment.
- Private keys are kept outside production. A recovery takes two people, and there are protected
  copies of what each of them keeps.
- For the pilot, up to 24 hours of ordinary data may be lost with a host. This is provisional. **No
  security decision that was independently confirmed may be lost.**
- The periods below stay provisional, and so do the 750 days for
  [copies of stored files](STORED_FILE_RECOVERY.md#how-long-a-copy-is-kept).
- AWS S3 is the preferred first candidate, subject to data residency and governance approval.
- This store and the security archive have separate credentials and separate administrators.
- The keys are with independent custodians, offline, and it takes two of them to recover.
- Staff-assisted recovery stays deferred, and R-23 partly mitigated.

These are decisions, not things that were done. No store, account, key or keeper exists yet.

## What is kept, and for how long

| Copy             | Taken                                   | Kept               | At most, at one time         |
| ---------------- | --------------------------------------- | ------------------ | ---------------------------- |
| Daily            | Every night, before and after a release | 30 days            | 30, and two for each release |
| Weekly           | The first of the week, from Sunday      | 90 days            | 13                           |
| Monthly          | The first of the month                  | 12 months          | 12                           |
| Security archive | All the time                            | At least 13 months | Everything in that time      |

These are proposed. No period is in the software: each is what its bucket is set to, and the daily
check is told what was agreed. A store removes a backup up to seven days after its period, which the
check allows.

A weekly or monthly copy is a daily one that is stored again to be kept longer, not another dump. If
Sunday's is missed, Monday's takes its place.

Anything done since the last night's backup, up to a day of work, is lost with the host. That is the
24 hours that were accepted, and it holds only while a backup leaves the host every night: when one
is missed it is more, and the operator is told after 26 hours. Revocations, withdrawals and erasures
that somebody was told are done are not lost: they are in the security archive.

## The security archive outlives every backup

A backup can be recovered only while the archive still has everything since it was taken. So:

- the archive is kept for the longest time any backup is, and at least a month more, for the
  recovery itself: 13 months, set as **400 days**;
- **every** copy counts: disk snapshots at the hosting provider, copies on somebody's laptop, one
  kept for a dispute. If one is to be kept longer, the archive's period is made longer first;
- it is made shorter only after the last backup from before the change has ended;
- its keys, the service's old ones and the keeper's, stay trusted for the same time;
- every release must still read archive entries, and migrate backups, that are 13 months old.

The keeper's hourly check gets the same number, `--retention-days 400`, and fails if the archive's
own setting is below it. It cannot know about a backup nobody told the keeper of.

## Encryption

A backup is encrypted on the host, before it is written to a disk or sent anywhere, with a
**public** key. The host never has the private one, so taking over the host opens no old backup. The
storage encrypts as well. That protects its disks, and does not replace this.

It is AES-256-GCM in the CMS format, for an RSA certificate, so any OpenSSL from 3.0 opens it. One
that was altered fails at its end, and nothing of it is kept then. The checksum is of the encrypted
file, so that it can be checked without the key.

`scripts/pilot/deploy.sh` cannot decrypt what it has just made, so the same dump goes two ways at
once: to be encrypted, and into the copy that the rehearsal uses. Neither is a file.

## Checked before any of it is run

Whoever has the certificate can encrypt, so a backup that opens with the right key proves nothing
about who made it, and it could hold any SQL at all. So the checksum of each backup is written into
the database, and from there into the security archive, together with its certificate.

`restore.sh` first makes a private copy of the encrypted file and asks the archive about that. Until
the archive has vouched for it, nothing is decrypted and no database is looked at. The answer counts
only if:

- the archive's segments are signed, complete and in order, and locked against deletion;
- a checkpoint that its keeper signed covers the record of this backup, so that production alone
  cannot have added it since;
- the record is of this very file, of this system and this environment.

There is no option to go on without. `recover-database.js` checks once more afterwards, with the
last checkpoint. A backup of Keycloak is checked against Witness's own database, which was recovered
first.

## Uploaded is not verified

The host cannot read what it sent. An upload that succeeded, or a store that answers "there is one
of that name already", says nothing about what is there. So there are two states:

- **Uploaded**: the store accepted it from this host.
- **Verified**: somebody outside production read it to its end where it is kept, found that it is
  encrypted, has the right checksum, was not written over and is locked for its period, and signed a
  **receipt** for that with a key that production does not have.

Receipts are kept beside the backups, below `_receipts/<environment>/`. The host reads them, and
believes only those signed with a key in `WITNESS_BACKUP_VERIFIER_KEYS`, for that environment,
period and file. **A copy on the host is deleted only on such a receipt**, read at that moment, and
only after `WITNESS_BACKUP_LOCAL_DAYS`, 7 unless it is set and at most 30. If nobody verifies,
nothing is deleted and the disk fills, so the operator is told when nothing was verified for 52
hours.

If the store already has something of that name and there is no receipt for it, sending fails and
the copy stays on the host. Have the backups inspected. If what is there is whole it gets its
receipt, and the next sending succeeds. If not, the inspection says so: keep the local copy and find
out who wrote it.

```bash
WITNESS_COMPOSE=1 bash scripts/ops/confirm-backups.sh <folder> [minutes to wait]
```

says whether every backup in a folder on the host was verified, and fails if one was not.

A receipt does not say that a backup can be decrypted or recovered. Whoever verifies has no key for
it.

## Keys

### Which key opens which backup

Each backup is recorded with the SHA-256 fingerprint of its certificate, in Witness's database, in
the security archive, and in what `backup.sh` prints. To see all that are on record, with the
recovery's credentials for the archive:

```bash
WITNESS_COMPOSE=1 WITNESS_BACKUP_IMAGE=<image> scripts/ops/restore.sh --list
```

prints when each was taken, its system, checksum and certificate. The fingerprint of a certificate:

```bash
openssl x509 -in backup.crt -outform DER | sha256sum
```

Backups from before this was recorded show `unknown`. A key that does not fit fails without changing
anything, and `restore.sh` says which certificate is needed.

### Keeping it: two people, and copies

The private key is made on a machine that is not production's and stays offline. It is encrypted
with a passphrase as it is made, and **the key and its passphrase are kept by different people**, so
that neither can open a backup alone, and neither runs production:

| What              | Kept by              | Copies                                            |
| ----------------- | -------------------- | ------------------------------------------------- |
| The encrypted key | The first custodian  | Two, offline, in places that do not fail together |
| Its passphrase    | The second custodian | Two, on paper or offline, in two other places     |
| The certificate   | Anybody              | With the key, under its fingerprint               |

No person or place ever has both. Each custodian names a deputy who knows where the copies are.
Write down who has what and when each copy was last looked at, never the secrets themselves. Every
quarter, and whenever a custodian changes, open one recent backup in a drill from the second copies.
When a custodian leaves, change the key.

The software takes a key with a passphrase, and does not know who typed it. **That there are two
people is a rule for people, and nothing here enforces it.**

### Changing it

Every year, when a custodian leaves, and at once if the key may have been seen. Backups stop when
the certificate runs out, after 30 days of warnings.

1. The custodians make a new pair, as [below](#setting-it-up), and its copies, and open something
   small that was encrypted for it.
2. Only the new certificate goes to the host, in place of the old one. Compare its fingerprint with
   the custodians', by another way than it was sent.
3. Run `scripts/pilot/backup.sh`. It prints the new fingerprint.
4. **Keep the old key**, its passphrase and all their copies. Nothing is encrypted again: older
   backups still need it, and the locked ones could not be replaced.
5. Destroy the old one only when `--list` shows the last backup made for it, the longest period
   since then is over, the daily check finds none that should have ended, and no other copy is kept
   for a dispute or on somebody's disk. Both custodians confirm it, and write it down.

If the old key may have been seen, a change protects only what comes after it. What is in the store
stays readable to whoever has both key and file until it ends, and cannot be deleted sooner. Change
the store's credentials, and treat it as a possible disclosure of what is in those backups.

### Bringing back a backup made for an older key

As [below](#bringing-one-back). The fingerprint from `--list` says which key to ask the custodians
for. An expired certificate does not matter for opening one. The two systems' backups of one night
can need different keys if the change was between them.

## Where they are

- Not on the production host, and not in the security archive's account. Three parties, so that no
  one of them can both restore an old state and hide that it is old.
- In a `sovereign` deployment all of it is inside that deployment's boundary (ADR-0009). Copies
  elsewhere, encrypted ones included, are for whoever has authority over the data to decide. The
  software refuses AWS there. It cannot tell where any other address is.
- Independent then means other administrators, credentials and hardware than production has, not
  another country or company. The address, region and bucket are settings of each deployment, and
  none has a default. The keys and their copies are inside the same boundary.

## Setting it up

Not provisioned, and not to be before the founder authorises it.

1. **An account of its own**, with neither production's administrators nor the archive's, and MFA
   for each.
2. **Three buckets**, `<name>-daily`, `<name>-weekly` and `<name>-monthly`, because a bucket has one
   default retention. Each with public access blocked, versioning, default encryption, and Object
   Lock with that period as default retention in **compliance** mode. In that mode nobody can delete
   a version early, the account's root user included, so **a period that is too long cannot be
   undone**. Try it with one day first.
3. **A lifecycle rule** in each, for the whole bucket: expire current versions one day after the
   period, delete noncurrent ones a day later, and abort incomplete uploads after a day.
4. **The host's credentials** may do `s3:PutObject` and `s3:AbortMultipartUpload` below
   `<environment>/`, and `s3:GetObject` below `_receipts/<environment>/`, and nothing else. Above
   all, they may write nothing below `_receipts/`. So name each bucket in full: in a policy for
   `<name>-*/<environment>/*` the first `*` also covers slashes, and so `_receipts/`. A receipt made
   that way is not believed without the signature, but it could take the place of a real one.
5. **A bucket policy** that denies `s3:PutObject` without `If-None-Match`, except for the parts of
   an upload, and denies deletion to everyone
   ([how](https://docs.aws.amazon.com/AmazonS3/latest/userguide/conditional-writes-enforce.html)).
   The rehearsal does not have it. Without it the host's credentials could store another version
   over a backup. The first one would still be there, and is the one that is fetched.
6. **The verifier's credentials**, for the daily check: `s3:GetObject`, `s3:GetObjectVersion`,
   `s3:GetObjectRetention`, `s3:ListBucket`, `s3:ListBucketVersions`, `s3:GetBucketVersioning`,
   `s3:GetBucketObjectLockConfiguration`, `s3:GetEncryptionConfiguration` and
   `s3:GetLifecycleConfiguration`, and `s3:PutObject` below `_receipts/<environment>/`. With them
   goes a signing key, made [like the archive's](DATABASE_RELEASE_GATES.md#setting-up-the-archive).
   Production gets only its public half, as `WITNESS_BACKUP_VERIFIER_KEYS`. When it is replaced,
   both public halves stay there until the last receipt of the old one has ended. **The reader's
   credentials**, for a recovery: `s3:GetObject`, `s3:GetObjectVersion` and `s3:ListBucketVersions`.
   Neither is ever kept on the production host, and neither opens anything without the private key.
7. **The certificate**, made by the custodians on a machine of theirs. It asks for the passphrase.
   Both databases use the same one, and it has to be RSA:

   ```bash
   openssl req -x509 -newkey rsa:4096 -days 730 -subj "/CN=witness-backup" \
     -keyout backup.key -out backup.crt
   ```

8. **The settings**, `WITNESS_BACKUP_CERTIFICATE`, `WITNESS_BACKUP_VERIFIER_KEYS` and
   `WITNESS_BACKUP_STORE_…`, as in [`.env.example`](../../deployments/cloud-managed/.env.example).
   The API refuses to start if it is given any of the credentials or the signing key itself. Only
   the `backup-store` service gets the host's, for one command at a time.

Cloudflare R2 has neither versioning nor Object Lock of this kind, so it does not do for this.

## Every night, and every day

On the host, from [its crontab](PILOT_OPERATIONS.md#backup): `scripts/pilot/backup.sh`. It backs up
both databases, sends both, and waits until the security archive has them on record. It fails if any
of that did not happen.

On a machine of whoever verifies the backups, once a day, with the verifier's credentials and
signing key, and nothing that opens a backup:

```bash
WITNESS_ENVIRONMENT_ID=<environment> \
  WITNESS_BACKUP_STORE_VERIFIER_ACCESS_KEY_ID=… \
  WITNESS_BACKUP_STORE_VERIFIER_SECRET_ACCESS_KEY=… \
  WITNESS_BACKUP_VERIFIER_SIGNING_KEY=… \
  node dist/operations/inspect-backups.js --daily-days 30 --weekly-days 90 --monthly-days 365
```

with the store's address, region, bucket name and profile as production has them. It reads each
backup that has no receipt yet to its end, and signs for it if it is what its name says. It fails if
one is damaged or not encrypted; if either database has no backup from the last 26 hours; if one was
written over, marked as deleted early, or is not locked for its period; if one should have ended and
is still there; or if a bucket is not set as described here. **A host that is gone can tell nobody,
so whatever runs this has to tell a person when it fails.**

## When it fails

`WITNESS_OPERATOR_ALERT_EMAIL` gets a message when either database has had no backup leave the host
for 26 hours, and when none was verified for 52, every four hours while it lasts, and once when it
is over. Witness goes on answering.

1. **"did not reach the … backups".** The line above says what the store answered. The backup is
   still on the host. Run `scripts/pilot/backup.sh` again, or wait for the next night.
2. **"the security archive has no record of them yet".** The backups are off the host. They can be
   recovered once the API has reached the archive, which it does by itself.
3. **"must be the file of a certificate that is still valid".** Backups stop when it runs out, after
   30 days of warnings. [Change the key](#changing-it).
4. **"nobody has verified what it is", or an alert that none was verified.** Ask whoever runs the
   daily check. Free no space by deleting local copies by hand: they may be the only ones that are
   whole.
5. **Nothing was said.** Look whether the crontab ran at all.

## Bringing one back

For a recovery or a drill, on the host that is to serve it, with both custodians, and the key and
the credentials brought for this and taken away again afterwards. A new host needs the release's
image, its `.env`, and `WITNESS_BACKUP_IMAGE` naming that image.

First ask the archive's keeper for [a checkpoint](DATABASE_RELEASE_GATES.md#checkpoints-every-hour).
An ordinary one is enough here, also when its command fails only because the service is silent. If
the last hourly one is newer than the backup, that one does.

```bash
export WITNESS_COMPOSE=1 WITNESS_BACKUP_IMAGE=…
export WITNESS_BACKUP_STORE_READER_ACCESS_KEY_ID=… WITNESS_BACKUP_STORE_READER_SECRET_ACCESS_KEY=…
export WITNESS_SECURITY_ARCHIVE_RECOVERY_ACCESS_KEY_ID=… WITNESS_SECURITY_ARCHIVE_RECOVERY_SECRET_ACCESS_KEY=…
scripts/ops/restore.sh --list
scripts/ops/fetch-backup.sh --list
scripts/ops/fetch-backup.sh daily <witness-….dump.cms> <folder>
scripts/ops/fetch-backup.sh daily <keycloak-….dump.cms> <folder>
scripts/ops/restore.sh <folder>/<witness-….dump.cms> <private key>
```

The second custodian types the passphrase, or puts it into a file that only this command reads,
`WITNESS_BACKUP_KEY_PASSPHRASE_FILE`, and removes that file afterwards.

Then go on with [recovering the
database](DATABASE_RELEASE_GATES.md#recovering-after-any-restoration), and after it with [the
identity provider](IDENTITY_PROVIDER_RECOVERY.md#recovering). Neither is served before that.

## What ends, and what somebody can be told

Something that was erased stays in backups from before, encrypted, for up to 12 months. A recovery
erases it again before anybody can sign in. That goes for stored files as well: their copies can be
opened only through such a backup ([in detail](STORED_FILE_RECOVERY.md#erased-content-in-older-backups)).
Whether 12 months is acceptable for participants' data
under the law and the agreements that apply is not established here, and **needs legal advice before
real participant data**. The privacy information has to say it.

## Showing that it works

- Every day: [the check](#every-night-and-every-day).
- Every quarter: one daily and one monthly copy, taken from the storage, decrypted, restored on
  another host and recovered in full
  ([how](DATABASE_RELEASE_GATES.md#recovering-after-any-restoration)), with the time it took written
  down. Nobody has done this yet. It belongs to the recovery rehearsals.
- Every quarter: a list of every copy that exists, against the table above.

## Limits

- **Up to a day of work is lost with the host**, as above.
- **The private key is the only way in.** If it is lost with all its copies, so is every backup made
  for it. If it is taken together with the reader's credentials, everything in them can be read, for
  as long as they are locked. Nothing here can take a copy back.
- **Whoever takes over the host while it runs** reads the live database, whatever is encrypted here.
  They could also make a false backup and put it on record, and the archive would then vouch for it.
  What the check before restoring keeps out is a file from anybody else, or from after the host was
  lost. Backups from before the takeover cannot be read, changed or removed from there.
- **A backup needs the copies of stored files from its own time.** The daily check of the files looks
  for them, for every backup that is kept. The check of the backups does not.
- **Each backup is verified once**, soon after it arrives. Later damage in the store is found only
  when it is fetched, or in a drill.
- **A receipt says nothing about what is inside.** That a backup can be decrypted and recovered is
  shown when a release is deployed, on the same dump, and otherwise only by a drill.
- **Checking a backup reads the whole archive.** How long that takes with a year of it was not
  measured.
- **Restored by hand, with `pg_restore` or from a disk snapshot, a copy is not checked before it
  runs**, and leaves no note of the file. Everything else about recovering still applies.
- **The hosting provider's own snapshots are not encrypted by this**, and count as copies.
- **Unencrypted backups from before this are refused**, and `backup-status.sh` reports them. Keep
  them, on the host and protected, until `confirm-backups.sh` has succeeded for the new ones. Then
  delete them.
- **The largest tried was 150 MB.** Larger ones are sent in parts of 64 MiB, which S3 allows up to
  about 600 GB. How long a real one takes is not known.
- **Nothing here was tried against AWS**, or any store but MinIO.

## The other two systems

The identity provider's database goes the same way, and has [its own way
back](IDENTITY_PROVIDER_RECOVERY.md). Stored files that are not in the database go to a bucket of
their own in the same store, and have [theirs](STORED_FILE_RECOVERY.md).

## To decide before it is provisioned

1. Whether the monthly copies are needed for 12 months, given what they keep of erased content.
2. Who the two custodians and their deputies are, who verifies the backups, and who keeps the
   security archive.
3. Which provider the backups go to, for the pilot and for a sovereign deployment, and what that
   costs. No price has been worked out.
