# Backup lifecycle

**Status:** Proposed; the periods are provisional until the legal and data governance review, and
nothing here is built or provisioned

**Owner:** Witness Platform Operations

A proposal for the founder's review, from the periods set on 26 December 2026. Approving it would not
yet authorise buying storage or switching on a retention that cannot be undone.

Today `scripts/ops/backup.sh` writes an unencrypted dump and its checksum on the host itself. Nothing
encrypts it, moves it or ends it.

## What is kept, and for how long

| Copy             | Taken                                    | Kept               | At most, at one time            |
| ---------------- | ---------------------------------------- | ------------------ | ------------------------------- |
| Daily            | Every night, and before every deployment | 30 days            | 30, and one for each deployment |
| Weekly           | The one from Sunday                      | 90 days            | 13                              |
| Monthly          | The one from the first of the month      | 12 months          | 12                              |
| Security archive | All the time                             | At least 13 months | Everything in that time         |

A weekly or monthly copy is a daily one that is kept longer, not another dump. Anything done since the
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

`scripts/pilot/deploy.sh` rehearses with the dump it has just made, before encrypting it. It deletes
the plain file afterwards.

## Where they are

- Not on the production host, and not in the security archive's account. Three parties, so that no one
  of them can both restore an old state and hide that it is old.
- The production host may add a backup, and may not read, change or delete one. Each is locked against
  deletion for its period, and removed by the storage when it ends.
- In a `sovereign` deployment all of it is inside that deployment's boundary (ADR-0009). Copies
  elsewhere, encrypted ones included, are for whoever has authority over the data to decide.

## What ends, and what somebody can be told

Something that was erased stays in backups from before, encrypted, for up to 12 months. A recovery
erases it again before anybody can sign in. Whether 12 months is acceptable for participants' data
under the law and the agreements that apply is not established here, and **needs legal advice before
real participant data**. The privacy information has to say it.

## Showing that it works

- Every day: the newest backup is under 26 hours old, arrived whole, and is encrypted. If not, the
  operator is told.
- Every quarter: one daily and one monthly copy, taken from the storage, decrypted, restored on another
  host and recovered in full ([how](DATABASE_RELEASE_GATES.md#recovering-after-any-restoration)), with
  the time it took written down.
- Every quarter: a list of every copy that exists, against the table above.

## The other two systems

The identity provider's database and the stored files need the same periods and encryption, and their
own way back. The identity provider's is written encrypted, and can be
[recovered](IDENTITY_PROVIDER_RECOVERY.md), but it stays on the host and has no end yet. For stored
files nothing exists. Each [blocks a production release](DATABASE_RELEASE_GATES.md#what-blocks-a-production-release).

## To decide before it is built

1. Whether the monthly copies are needed for 12 months, given what they keep of erased content.
2. Who keeps the private keys, and who keeps the security archive.
3. Where the backups go, for the pilot and for a sovereign deployment, and what that costs. No price
   has been worked out.
