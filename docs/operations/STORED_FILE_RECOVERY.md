# Stored files: backup and recovery

**Status:** Built, and tested on disposable machines; not used in production. No store is
provisioned, and the periods are provisional

**Owner:** Witness Platform Operations

Recordings, documents and images that people upload are kept in one of two places. This is how each
is backed up, and how the files are made to match a database that was recovered.

- **In the database**, always in the `sovereign` profile. They are in every
  [database backup](BACKUP_LIFECYCLE.md), and come back with it. There is nothing to copy, and only
  a check to run after a recovery.
- **In a file store**, an S3-compatible one, where the `hybrid` profile has one configured. A
  database backup then holds the record of a file, and not the file. The rest of this is mostly
  about those.

Nothing here authorises buying storage, a deployment, a migration, or a recovery in production. Each
needs the founder's authorisation.

## What is done, tested and outstanding

"File tests" are `file-copies.live.test.ts` and `sealed-file.test.ts`, with real PostgreSQL.
"Rehearsal" is `scripts/release/rehearse_recovery.py`, with a real S3-compatible store (MinIO), the
pilot's own Compose file and scripts. Every pull request must pass both.

| Safeguard                                                                       | Implemented                                              | Tested by                                                       | Outstanding before production                            |
| ------------------------------------------------------------------------------- | -------------------------------------------------------- | --------------------------------------------------------------- | -------------------------------------------------------- |
| Every file in the file store has an encrypted copy in another store             | Yes, nightly                                             | File tests; rehearsal                                           | **The store itself.** Never tried against AWS            |
| Production cannot read, list, change or delete a copy                           | The software needs no more than to add                   | Rehearsal, with separate rights for each                        | The account, the policies and the people                 |
| Production has nothing that opens a copy                                        | Yes                                                      | File tests, with other keys; rehearsal                          | A real certificate, and people who keep its key          |
| A copy that arrived is told from one that was checked                           | Yes, by somebody outside production                      | File tests: missing, damaged, written over, unlocked, too old   | Somebody to run it daily, and a way for it to reach them |
| A file that was altered or lost is noticed, and never copied over a good copy   | Yes                                                      | File tests                                                      | A real address for the alert, and a message received     |
| A file that was erased does not come back, and its copy can no longer be opened | Yes, once the database backups from before it have ended | File tests, also when both happen at the same moment; rehearsal | The periods, approved                                    |
| After the file store is lost, every file with a record comes back as it was     | Yes                                                      | File tests; rehearsal, opened through the API                   | A drill with a real amount of data                       |
| Files are compared to the recovered database, and what does not match is named  | Yes, for both places                                     | File tests; rehearsal                                           | None known                                               |
| Copies are made again before they end, and for a new certificate                | Yes                                                      | File tests, with the clock moved                                | Nobody has waited for a real one to end                  |
| A copy ends                                                                     | Checked, and done by the store                           | The setting only                                                | The periods, approved                                    |

## How it works

**Each file has a key of its own.** A copy is encrypted with AES-256-GCM on the way out. Its key is
wrapped with the backup certificate, and only the wrapped key is kept, in Witness's database beside
the file's record. To read a copy takes three things: the copy, a database that has its wrapped key,
and the private key that is kept offline. Production has the second, and can get neither of the
others.

**So a copy lasts only as long as its record.** When a file's record is deleted, by an erasure or
otherwise, its wrapped key goes in the same step. The copy stays in the store, because nobody can
delete it early, but it can be opened only through a database backup from before the deletion. When
the last of those ends, nothing opens it any more. Erased files therefore have the same end as
everything else that was erased:
[up to 12 months](BACKUP_LIFECYCLE.md#what-ends-and-what-somebody-can-be-told), as proposed.

**A copy's checksum is in the database too.** A database backup is recovered only if the security
archive knows it, so what is brought back is what that backup says, whoever could write to the
store. This rests on [the check of the backup](BACKUP_LIFECYCLE.md#checked-before-any-of-it-is-run).

**A name says nothing.** It is the checksum of the encrypted copy. There is no organisation, person
or file name in it. The store does see how large each copy is, and when it came.

**What is altered is not copied.** Each file is compared to the checksum from when it was uploaded.
Resources uploaded before this have none, so their first copy records it, after their size was
compared. One that had been altered before then without a change of size would not be noticed.

## Which certificate, and changing it

Every copy is recorded with the certificate it was made for: the SHA-256 of its DER, the same that

```bash
openssl x509 -in backup.crt -noout -fingerprint -sha256
```

prints, without the colons and in lower case. It is the certificate of the database backups. It has
to have an RSA key of at least 3072 bits.

To change it, put the new one in `WITNESS_BACKUP_CERTIFICATE`. The next night **every** file is
copied again for it, which takes as long, and costs as much, as the first time. Keep the old private
key until the last database backup that was made for it has ended, as for those backups. Nothing
newer needs it. Until then a recovery may need both, and takes several:
`recover-files.sh <new.key> <old.key>`. If a key is missing it says which certificate it belongs to.

Who keeps the private keys, and that a recovery takes two people, is the same as
[for the database backups](BACKUP_LIFECYCLE.md#keeping-it-two-people-and-copies). Nothing in the
software enforces it.

## How long a copy is kept

A database backup that is recovered on its last day still needs the copies it speaks of. So the
bucket has to keep one for longer than:

> the days after which files are copied again + the longest any database backup is kept + a week

| Setting                  | Proposed | Where                                              |
| ------------------------ | -------- | -------------------------------------------------- |
| Copied again after       | 365 days | `WITNESS_FILE_RECOPY_DAYS`, on the host            |
| Monthly database backups | 365 days | [their bucket](BACKUP_LIFECYCLE.md)                |
| Copies of files          | 750 days | the bucket's own default retention, and its expiry |

That is up to three copies of each file at a time. Copying again sooner needs a shorter period and
keeps more copies. The longer period does not keep erased files readable for longer: their keys have
gone by then. All of these are provisional until the legal and data governance review.

## Setting it up

Not provisioned, and not to be before the founder authorises it. Everything in
[setting up the backup store](BACKUP_LIFECYCLE.md#setting-it-up) applies, with:

1. **A fourth bucket** there, `<name>-files`: public access blocked, versioning, default encryption,
   and Object Lock with the period above as default retention in **compliance** mode. A period that
   is too long cannot be undone. Try it with one day first.
2. **A lifecycle rule** for the whole bucket: expire current versions one day after the period,
   delete noncurrent ones a day later, and abort incomplete uploads after a day.
3. **The same three pairs of credentials.** The host's may do `s3:PutObject` below `<environment>/`
   in this bucket as well. Those of the recovery may read it, and those of whoever verifies may look
   at its settings too, as in the other buckets. Neither of the last two is ever on the host.
4. **`WITNESS_FILE_RECOPY_DAYS`**, if it is not to be 365.

The store has to be another than the file store, with other administrators. The software refuses the
same bucket and the same credentials. It cannot tell whose account it is. In a `sovereign`
deployment files are in the database, and all of its backups stay inside the deployment's boundary.

## Every night, and every day

On the host, `scripts/pilot/backup.sh` copies the files first and then backs up the databases, so
that the backup has the keys of the copies. It looks at every file, copies those that have no copy
or not one that is recent enough, and sends a list of the copies that the database now relies on. If
files fail, the databases are backed up all the same, and it fails at the end. A deployment does not
copy files.

Outside production, whoever verifies the database backups runs this once a day as well, after the
host's. It needs their credentials, and neither a key nor the database:

```bash
WITNESS_ENVIRONMENT_ID=<environment> \
  WITNESS_BACKUP_STORE_VERIFIER_ACCESS_KEY_ID=… \
  WITNESS_BACKUP_STORE_VERIFIER_SECRET_ACCESS_KEY=… \
  node dist/operations/inspect-files.js --days 750 --backup-days 365
```

It reads every new copy to its end, and each of the others about once a month. It fails if one that
is relied on is missing, damaged, not locked, or would end before a backup from today; if the host
has listed nothing for 26 hours; if files were gone or altered; or if the bucket is not set as
described. **Whatever runs this has to tell a person when it fails.**

That a copy was sent means only that the store took it. Nothing in Witness treats it as more than
that, and nothing is ever deleted because of it. So there are no receipts for these copies, as there
are [for the database backups](BACKUP_LIFECYCLE.md#uploaded-is-not-verified): the files stay where
they are.

## When it fails

`WITNESS_OPERATOR_ALERT_EMAIL` gets a message when for 26 hours not every file was seen in the file
store with a copy. Witness goes on answering. The nightly run names each file by the id of its
record:

1. **"it is not in the file store any more"** or **"it is not what was stored"**. Find out why
   first. Earlier copies are kept. Bring the file back as below. If there is no copy, ask whoever
   uploaded it. The message repeats until the file is back or its record is deleted.
2. **"could not be looked at or copied this time"**, or **the backup store answered** with an error.
   Run `scripts/pilot/backup.sh` again, or wait for the next night. What was copied stays copied.
3. **The certificate is not valid now.** Backups of the databases stop as well. Make a new pair.

## Bringing files back

With the founder's authorisation in production. When the host was lost, do all of
[recovering the database](DATABASE_RELEASE_GATES.md#recovering-after-any-restoration) first. It
repeats every erasure since the backup, and this goes by what is left. It refuses a database that is
not recovered. When only the file store was lost, Witness can go on running.

1. If the file store itself is gone, set up an empty one and put it in `S3_…`.
2. Look, without a key. This changes nothing:

   ```bash
   WITNESS_COMPOSE=1 scripts/ops/recover-files.sh --check
   ```

3. If it names any as `lost`, and with the reader's credentials and the private key brought for this
   and taken away again afterwards:

   ```bash
   export WITNESS_BACKUP_STORE_READER_ACCESS_KEY_ID=… WITNESS_BACKUP_STORE_READER_SECRET_ACCESS_KEY=…
   WITNESS_COMPOSE=1 scripts/ops/recover-files.sh <private-key.pem>
   ```

   It can be stopped and started again. The audit history says that it ran, as
   `stored_files.recovered`.

4. Read what it says:

   | Word          | What it means                                                                        | What to do                                                                                               |
   | ------------- | ------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------- |
   | `whole`       | There, and what was uploaded                                                         | Nothing                                                                                                  |
   | `broughtBack` | Was gone, or replaced on request, and is there again                                 | Nothing                                                                                                  |
   | `unverified`  | There with the right size, and never had a checksum                                  | The next nightly copy records one                                                                        |
   | `altered`     | There, and not what was uploaded                                                     | Find out why. Keep what is there if it may be needed. Then the same command with `--replace-altered`     |
   | `lost`        | Gone, and no copy of it could be opened                                              | If `keysNeeded` names a certificate, bring its private key. Otherwise tell the workspace's administrator |
   | `unclaimed`   | In the file store, and of no record: uploaded after the backup, or left by a failure | See [limits](#limits). Nothing is deleted                                                                |

5. Open a recording and a document in Witness.

In the `sovereign` profile only step 2 is needed. It compares the files in the database to their
checksums.

## Limits

- **Up to a day of uploads is lost** if the file store and its latest files are lost, as with other
  work. The founder accepted 24 hours for the pilot (27 December 2026). A file that was uploaded
  between the nightly copy and the end of the database backup has a record and no copy. If the file
  store is lost as well it is named as `lost`.
- **The records of files that were uploaded after the backup are lost with a host**, while the files
  may still be in the file store. They are listed as `unclaimed` and nobody can open them. Among
  them may be one whose erasure was confirmed after the backup and not carried out yet, because a
  session that the backup does not have cannot be erased again. **Whether to delete unclaimed files
  is a decision for the founder.** There is no command for it yet. Files of an organisation that was
  itself added after the backup are not even listed.
- **A resource that was removed in the ordinary way** after the backup comes back with its record,
  as [other ordinary deletions do](DATABASE_RELEASE_GATES.md#limits), and so does its file.
  Confirmed erasures do not.
- **The list of what is relied on comes from the host.** Whoever takes the host over could send a
  false one, or false copies. They cannot read, change or remove the copies from before.
- **Whoever takes over the host** can read the files themselves, whatever is encrypted elsewhere.
- **Witness does not compare a file to its checksum when somebody opens it.** That is done when it
  is copied and in a recovery. Between copies only its size is looked at, every night.
- **Files are read whole into memory**, one at a time. The largest that Witness accepts is set by
  `WITNESS_MAX_EVIDENCE_ATTACHMENT_MB`, and is 50 MB for resources.
- **How long it takes with a real amount of data is not known.** The rehearsal has three small
  files.

## To decide before it is provisioned

1. The periods, with those of the database backups. No price has been worked out.
2. Who administers the store, and that they are not the file store's administrators.
3. What happens to unclaimed files after a recovery.
