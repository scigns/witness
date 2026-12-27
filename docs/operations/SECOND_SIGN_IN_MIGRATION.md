# Second sign-ins: deployment and forward recovery

**Status:** Prepared for review; not used in production

**Owner:** Witness Platform Operations

For migration `20261225120000_second_sign_in` and the release that carries it. Nothing here has been
done in production, and each step there needs the founder's authorisation first.

**Roll forward only.** Once this migration has run, do not start an API from before it. Two things
would go wrong:

- It does not know what a sign-in may reach. A work sign-in would open the personal workspace again.
- It cannot read an account whose address has been removed. That person's requests would fail, and so
  would lists that include them.

The migration does not stop an older API from starting, so this depends on whoever deploys.

## What changes for people

- Everyone's work continues, with the sign-in and session they have.
- Personal workspaces close until their owner has a personal sign-in. Nothing in them is deleted or
  changed. The same goes for a personal download, deletion and retention period.
- Someone an organisation has added or invited, guests of a workspace included, must add another
  sign-in, with an address separate from work. The migration marks theirs as provided by an
  organisation, and that is not undone. Anyone else can confirm the one in use.
- Sessions from before have no record of when the person proved who they are. To change a sign-in they
  are asked for their password first.

Tell people with a personal workspace before deploying. Section 4 of the check below counts them.

## Before

1. Take a backup, check its checksum, and restore it into a separate database to prove that it works.
   Rehearse the rest of this page there.
2. Run `scripts/ops/preflight-workspace-scoping.sql` if it is still due, then
   `scripts/ops/preflight-second-sign-in.sql`. Both only read.

   | Section                       | What to do                                                                                                                                  |
   | ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
   | 1. Accounts share an address  | Stop. Find out from the people themselves whose it is. Never merge two accounts. The migration refuses until each address is one account's. |
   | 2. More than one sign-in      | Expect none. Each was given the account's address, so ask its owner to use both once afterwards.                                            |
   | 3. No sign-in at all          | Nobody can open these. Record them and change nothing.                                                                                      |
   | 4. Personal workspaces        | Tell their owners.                                                                                                                          |
   | 5. Reached only by a personal | After the migration only. Memberships of people who have never signed in, or were given while two sign-ins had other addresses.             |

3. Check that the identity provider sends `auth_time` in the ID token. Without it nobody can set up
   a personal sign-in, so every personal workspace would stay closed. Check that it sends `email` and
   `email_verified` too, or Witness writes to nobody and takes up no invitation.
4. Decide `WITNESS_REMOVED_ADDRESS_QUARANTINE_DAYS`. It is 90 if left out.

## Deploying

The API and the database change together, so there is a short stop.

1. Stop every API process. Do not run the old and new API side by side.
2. Run `prisma migrate deploy`. PostgreSQL applies this migration whole or not at all.
3. Start the new API, then the new web app. An older web app works with the new API, but shows
   buttons that are refused.
4. Run the check again. Section 1 must be empty.
5. With test accounts, confirm that a work sign-in is refused `/api/v1/me/export` with
   `PERSONAL_SIGN_IN_NEEDED`, that a personal one gets it, and that an ordinary member still reaches
   their organisation.

## If something goes wrong

**The migration refuses.** Nothing has changed, and the old API can be started again. Resolve what it
names, mark it with `prisma migrate resolve --rolled-back 20261225120000_second_sign_in`, and deploy
again. Both parts of this were rehearsed on a local database with two accounts sharing an address.

**The new API fails after the migration.** Keep it stopped, correct the release and deploy that. Do
not start the older one, and do not undo the migration: dropping its columns would forget which
sign-ins are personal and which addresses were removed.

**The database has to be restored from a backup.** A backup is from before some people removed a
sign-in, so restoring it lets a former employer back in. Before anyone can reach the API:

1. Keep the API stopped, and keep the damaged database.
2. Restore a backup taken after the migration if there is one. Otherwise run the migration on it.
3. Delete every row of `auth_session` and `auth_login_attempt`, so that nobody is signed in, and
   revoke every live row of `participant_capture_token`.
4. Copy every row of `retired_identity`, `removed_address` and `former_work_address` that the restored
   database lacks from the damaged one, and delete each `identity_link` whose identity is retired. In
   the damaged database, list the audit events whose action starts with `identity_link.`, and
   `user.notification_address_changed`, since the backup. Each is on the account it concerns.
5. For each account listed, make the restored one agree with the damaged one: its rows of
   `identity_link`, and its two addresses. This changes who can sign in, so it
   needs the founder's approval for that recovery and a second person to check it.
6. If the damaged database cannot be read, nobody can know which sign-ins were removed. Do not reopen
   accounts that hold a personal workspace until the founder has decided how.
7. Invitations that ended since the backup are pending again. Revoke all that were pending then and
   have administrators send them again.

There is no script for steps 4 to 7. They have not been rehearsed, and that is owed before production.

## Limits

- The migration was run on an empty database and on a small one filled by hand, never on production
  data. How long it takes there is not known. It scans four tables, and holds locks while it does.
- No release before this one has been tried against the migrated database, because none should be.
