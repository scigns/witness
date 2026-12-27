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

| Safeguard                                                                                       | Implemented                                              | Tested by                                                                        | Outstanding before production                            |
| ----------------------------------------------------------------------------------------------- | -------------------------------------------------------- | -------------------------------------------------------------------------------- | -------------------------------------------------------- |
| Every file in the file store has an encrypted copy in another store                             | Yes, nightly                                             | File tests; rehearsal                                                            | **The store itself.** Never tried against AWS            |
| Production cannot read, list, change or delete a copy                                           | The software needs no more than to add                   | Rehearsal, with separate rights for each                                         | The account, the policies and the people                 |
| Production has nothing that opens a copy                                                        | Yes                                                      | File tests, with other keys; rehearsal                                           | A real certificate, and people who keep its key          |
| A copy that arrived is told from one that was checked                                           | Yes, by somebody outside production                      | File tests: missing, damaged, written over, unlocked, too old                    | Somebody to run it daily, and a way for it to reach them |
| Each file is compared to what was stored again within 30 days, also where it has a good copy    | Yes, a limited amount every night                        | File tests: altered without a change of size, a limit that is too low; rehearsal | How long it takes with a real amount of data             |
| A file that was altered or lost is noticed, served to nobody, and never copied over a good copy | Yes                                                      | File tests; `src/storage` tests; rehearsal                                       | A real address for the alert, and a message received     |
| A file that was erased does not come back, and its copy can no longer be opened                 | Yes, once the database backups from before it have ended | File tests, also when both happen at the same moment; rehearsal                  | The periods, approved                                    |
| After the file store is lost, every file with a record comes back as it was                     | Yes                                                      | File tests; rehearsal, opened through the API                                    | A drill with a real amount of data                       |
| Files are compared to the recovered database, and what does not match is named                  | Yes, for both places                                     | File tests; rehearsal                                                            | None known                                               |
| Everything in the file store is listed, also of organisations that the database does not know   | Yes                                                      | File tests; rehearsal                                                            | A real amount of files                                   |
| What has no record is put in quarantine: kept, and out of reach of Witness                      | Yes                                                      | File tests: no record can take its name; rehearsal                               | **What finally happens to it**                           |
| A confirmed erasure removes its files also where the backup never knew of them                  | Yes                                                      | File tests; `restoration.live.test.ts`; rehearsal                                | None known                                               |
| Every database backup that is kept has the copies of files that it needs                        | Yes, checked daily from outside                          | File tests: one missing, one that ends before its backup; rehearsal              | The same store and people                                |
| An incomplete recovery is not taken for a complete one                                          | Yes: the command, the operator, and people in the app    | File tests: partial, wrong key, altered, repeated; rehearsal                     | A real address for the alert                             |
| Copies are made again before they end, and for a new certificate                                | Yes                                                      | File tests, with the clock moved                                                 | Nobody has waited for a real one to end                  |
| A copy ends                                                                                     | Checked, and done by the store                           | The setting only                                                                 | The periods, approved                                    |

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

## Every file is read again

That a good copy exists says nothing about the file itself, which may be damaged and still have its
size. So every night, after copying:

- each file is looked at for being there with its size, as before;
- some are read to their end and compared to their checksum: first those that something was wrong
  with, then those that were not read for the longest. It is enough of them that each has its turn
  within `WITNESS_FILE_VERIFY_DAYS`, 30 unless it is set, and at most 180;
- no more than `WITNESS_FILE_VERIFY_LIMIT_MB` is read for this in one night, 10,240 unless it is
  set. If some are a week late because of that, the run fails and says how many.

Files in the database are read again in the same way, one part of them each night.

A file that is not what was stored, or not there, is written down in `file_problem`. From then on
Witness serves it to nobody, not in exports either, and whoever may see its record is told so. That
ends when it was read again and found whole.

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
keeps more copies. All of these are provisional until the legal and data governance review: the
founder kept 750 days provisional on 27 December 2026.

**A backup is worth as much as the copies it needs.** So the daily check does not only look at what
is relied on now. For each database backup that is still kept, daily, weekly or monthly, it takes
the list that the host sent last before it, and fails if a copy on that list is missing, or ends
before that backup does. Backups from before the first list are counted as `backupsBefore`.

### Erased content in older backups

When something is erased, nobody can open it in Witness any more, and its file leaves the file store
when the worker next runs. **Encrypted, it can still be brought back by a recovery's credentials, a
private key and a database backup from before**, all of which are outside production. With the
proposed periods:

| Last kept in           | Until, after the erasure                                             |
| ---------------------- | -------------------------------------------------------------------- |
| Daily database backups | 30 days                                                              |
| Weekly ones            | 90 days                                                              |
| Monthly ones           | 365 days, and up to 7 more until the store removes it                |
| Afterwards             | Nothing opens the copy, although it stays until its own 750 days end |

- Text, and files that are kept in the database, are in those backups themselves, and end with them.
- The copy of a file has no key of its own beside it. The only ones are in the database and its
  backups, so when the last backup from before the erasure ends, the copy is unreadable for
  everybody.
- Any other copy of the database, such as a provider's disk snapshot or a dump that was kept for a
  dispute, makes this longer by its own age.
- A recovery from such a backup erases it all again before anybody can sign in.

What people are told about erasure has to say this. Whether these periods are lawful is not
established here.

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

AWS S3 is the founder's preferred first candidate (27 December 2026), subject to data residency and
governance approval. Nothing there exists yet, and nothing here was tried against it.

## Every night, and every day

On the host, `scripts/pilot/backup.sh` copies the files first and then backs up the databases, so
that the backup has the keys of the copies. It looks at every file, copies those that have no copy
or not one that is recent enough, [reads some of the others again](#every-file-is-read-again), and
sends a list of the copies that the database now relies on. If files fail, the databases are backed
up all the same, and it fails at the end. A deployment does not copy files.

Outside production, whoever verifies the database backups runs this once a day as well, after the
host's. It needs their credentials, and neither a key nor the database:

```bash
WITNESS_ENVIRONMENT_ID=<environment> \
  WITNESS_BACKUP_STORE_VERIFIER_ACCESS_KEY_ID=… \
  WITNESS_BACKUP_STORE_VERIFIER_SECRET_ACCESS_KEY=… \
  node dist/operations/inspect-files.js --days 750 --backup-days 365
```

It reads every new copy to its end, and each of the others about once a month. It fails if one that
is relied on is missing, damaged, not locked, or would end before a backup from today; if
[a backup that is still kept](#how-long-a-copy-is-kept) needs one that is missing or ends before it;
if the host has listed nothing for 26 hours; if files were gone or altered; or if the bucket is not
set as described. **Whatever runs this has to tell a person when it fails.**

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
3. **"were not compared to what was stored for more than a week after they were due"**. Raise
   `WITNESS_FILE_VERIFY_LIMIT_MB`, or allow more days.
4. **The certificate is not valid now.** Backups of the databases stop as well. Make a new pair.

## Bringing files back

With the founder's authorisation in production. When the host was lost, do all of
[recovering the database](DATABASE_RELEASE_GATES.md#recovering-after-any-restoration) first. It
repeats every erasure since the backup, and this goes by what is left. It refuses a database that is
not recovered. When only the file store was lost, Witness can go on running.

1. If the file store itself is gone, set up an empty one and put it in `S3_…`.
2. Look, without a key. This changes no file, and writes down what it finds:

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

   | Word                | What it means                                                                                                                                                     | What to do                                                                                               |
   | ------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
   | `whole`             | There, and what was uploaded                                                                                                                                      | Nothing                                                                                                  |
   | `broughtBack`       | Was gone, or replaced on request, and is there again                                                                                                              | Nothing                                                                                                  |
   | `unverified`        | There with the right size, and never had a checksum                                                                                                               | The next nightly copy records one                                                                        |
   | `altered`           | There, and not what was uploaded                                                                                                                                  | Find out why. Keep what is there if it may be needed. Then the same command with `--replace-altered`     |
   | `lost`              | Gone, and no copy of it could be opened                                                                                                                           | If `keysNeeded` names a certificate, bring its private key. Otherwise tell the workspace's administrator |
   | `quarantined`       | In the file store, and of no record: uploaded after the backup, or left by a failure. `ofUnknownOrganisations` says how many are of none that this database knows | See [quarantine](#files-without-a-record)                                                                |
   | `erased`            | A confirmed erasure was to remove it, and it was there again                                                                                                      | Nothing: it was deleted. With `--check` it is only named                                                 |
   | `erasedButRecorded` | A record still has a file that an erasure was to remove                                                                                                           | Find out why the record is still there. The erasure may have to be confirmed again                       |

5. It has to say `"complete": true`. Then open a recording and a document in Witness.

In the `sovereign` profile only step 2 is needed. It compares the files in the database to their
checksums.

### When a recovery is finished

**Not before `recover-files.sh` succeeds.** It does so only when each file with a record is there
and was compared to its checksum, and nothing that was erased is left. Until then:

- the command fails, also with `--check`, and `completed_at` in `file_recovery` stays empty;
- the operator gets a message when the database was recovered and its files were not compared, or
  not all of them came back, every four hours while it lasts, and once when it is over;
- in Witness each file is shown as **missing**, **altered**, or **not checked yet**. The first two
  cannot be opened. One that was not checked yet is compared at the moment somebody opens it, and
  refused if it is not right.

Witness can be used meanwhile: closing all of it because one recording is lost would help nobody. If
a file cannot be brought back at all, its workspace's administrator has to decide about its record.
As long as it is there, the recovery stays incomplete.

It can be run as often as needed. What is whole stays as it is, and a key that is found later brings
back what the first one could not. After another restoration it starts from the beginning.

### Files without a record

The whole file store is listed, whatever a name in it begins with. What has no record in this
database, and belongs to no upload in progress, is one of two things:

- **Erased.** Each confirmed erasure puts the names of its files into the security archive, so they
  are known even if the restored backup has neither the item nor its erasure. Those are deleted.
- **Not known.** It is written down in `quarantined_file` with its bucket, name, size and the
  organisation in its name, and stays where it is. Nothing in Witness leads to it: files are only
  served by way of a record, and the database refuses to give a record, or an upload, a name that is
  in quarantine or was erased. The nightly tidying of the store leaves it alone.

**Nobody has decided what finally happens to those.** There is no command that deletes or returns
them. They may be all that is left of what people uploaded after the backup, and they may hold
personal content, so they need an owner and a date. Until then whoever administers the file store
can read them, as they can all else in it.

## Limits

- **Up to a day of uploads is lost** if the file store and its latest files are lost, as with other
  work. The founder accepted 24 hours for the pilot (27 December 2026). A file that was uploaded
  between the nightly copy and the end of the database backup has a record and no copy. If the file
  store is lost as well it is named as `lost`.
- **The records of files that were uploaded after the backup are lost with a host**, while the files
  may still be in the file store. They are [in quarantine](#files-without-a-record) then.
- **Erasures from before this release** are known by name only if this database still had them when
  it was upgraded.
- **A resource that was removed in the ordinary way** after the backup comes back with its record,
  as [other ordinary deletions do](DATABASE_RELEASE_GATES.md#limits), and so does its file.
  Confirmed erasures do not.
- **The list of what is relied on comes from the host.** Whoever takes the host over could send a
  false one, or false copies. They cannot read, change or remove the copies from before.
- **Whoever takes over the host** can read the files themselves, whatever is encrypted elsewhere.
- **Damage in a file that nobody opens can go unnoticed** for up to `WITNESS_FILE_VERIFY_DAYS`, and
  a week more. Each file is compared to its checksum whenever it is opened, exported or transcribed,
  and refused if it differs. That alone tells no operator.
- **Files are read whole into memory**, one at a time. The largest that Witness accepts is set by
  `WITNESS_MAX_EVIDENCE_ATTACHMENT_MB`, and is 50 MB for resources.
- **How long it takes with a real amount of data is not known.** The rehearsal has three small
  files.

## To decide before it is provisioned

1. The periods, with those of the database backups. No price has been worked out.
2. Who administers the store, and that they are not the file store's administrators.
3. What finally happens to files in quarantine, who decides it, and by when.
