# Database release gates

**Status:** Built and rehearsed in tests; not used in production

**Owner:** Witness Platform Operations

Two conditions for every production release. Neither can be waived by leaving a setting out. Meeting
them authorises nothing: a deployment, a production migration and a restoration each still need the
founder's authorisation.

## Gate 1: an API serves only the database it was made for

Before it starts, the API compares the migrations it was built with to those applied, by name and
checksum. It stops, and names the migration, if one is missing, unknown, unfinished or different.
This holds in every deployment profile. `/ready` asks again while the API runs and reports `schema`
as down.

An API from before this gate does not ask. Migration `20261226120000_database_seal` renames the
column it finds sessions by, so it may start but signs nobody in. **Do not start one even so.**

To ask without starting anything: `node dist/operations/check-database.js --deployed`.

## Gate 2: a restored backup is not served until it is settled

A backup is from before some people removed a sign-in, left or had an invitation cancelled. Restoring
it would let them back in. So the database carries a seal that a restored copy does not match, and
outside the `development` profile the API refuses to start on it. Settling applies what was revoked
since, and seals it.

### Keep a record of what is revoked

After a loss, the record is the only thing that knows. It holds ids and hashes: no names, no
addresses, nothing anybody wrote. Hashes of addresses can be guessed at, so keep it private all the
same.

```cron
*/15 * * * * cd /path/to/witness && scripts/pilot/record-revocations.sh
```

Send the files to storage that does not go down with the host. The script does not do that, and
nobody has chosen where yet. **Whatever is revoked after the last record is lost**, so how often it
runs is how much can come back.

### Restore

1. Stop the API and everything else that uses the database. Keep the damaged one. If it can still be
   read, take a new record from it now.
2. `scripts/ops/restore.sh <backup>`. It refuses while anything is connected.
3. Run `prisma migrate deploy` with the release that will serve it.
4. Settle it, with the latest record:

   ```bash
   node dist/operations/settle-restored-database.js < revocations.json
   ```

5. Start that release. Check `/ready`, then sign in and open one session.
6. Tell administrators to send again the invitations they still mean, and tell everyone to sign in.
7. Delete again what was deleted since the backup
   ([Retention](PILOT_OPERATIONS.md#retention)).

Settling is one transaction, and is written to the audit history as `database.restored`. It:

- signs everyone out, and ends links for joining a session or recording to it;
- removes each sign-in that was removed since, and takes removed addresses off accounts;
- ends memberships, and suspends or deactivates accounts, as recorded;
- revokes **every** invitation still waiting, whoever sent it.

It only takes access away. It never adds a sign-in, and never moves one or a personal workspace to
another account. It refuses a record that is older than the backup.

### When there is no record

```bash
node dist/operations/settle-restored-database.js --unknown-since '?'
```

This refuses, and names the last moment the database knows of. Giving it that moment says that nothing
is known of revocations since then, and the audit history keeps that. **Removed work sign-ins and
ended memberships may then be back**, so do it only with the founder's approval, and have
administrators go through their members before people are told to sign in.

A database that held accounts before this gate was added is not sealed either, because nobody can tell
it from a copy. Settle it the same way, once.

## At every deployment

`scripts/pilot/deploy.sh` does this between taking its backup and changing anything:

1. It restores that backup into a separate database, applies the release's migrations, checks that the
   API refuses it, settles it, and checks that the API then accepts it.
2. It asks the image it would fall back to whether it could serve the result. An older image cannot
   after a new migration, so such a release needs an approved recovery manifest with the same
   migrations.
3. It drops the copy. If any of this fails, it stops, with production running as it was.

Only then does it stop the API, migrate, check the database and start the new API. If the migration
or that check fails, the API stays stopped. Correct the release and deploy it. Do not start the old
one.

The copy needs as much free space as the database, and is on the same server for as long as the
rehearsal takes.

## How it is tested

`restoration.live.test.ts` runs in the required integration job on GitHub, with real PostgreSQL, the
scripts above and the built API. `scripts/pilot/deploy.test.py` runs in the required test job, with
Docker replaced by a stand-in: the deployment script has not been run against a real host since this
was added.

## Limits

- **Copies of the server's files are not recognised.** A disk or volume snapshot carries the seal with
  it. So does a restore of rows alone into a database that was just created. Settle those by hand.
- **Sign-ins added since the backup are gone.** Someone who has none left is locked out. The result
  counts them. Staff-assisted recovery is not built.
- **Some things are not applied again:** erased content, withdrawn consent, changed roles, and
  restrictions set since the backup. Check them by hand before opening.
- **The identity provider is restored separately.** If its own backup brings an old account back,
  Witness still refuses it, because the identity is retired here.
- **The graph worker does not check.** It shows nobody anything, but stop it before a restoration, and
  rebuild the graph afterwards.
