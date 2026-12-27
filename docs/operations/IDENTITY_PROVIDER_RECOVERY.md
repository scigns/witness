# Identity provider: backup and recovery

**Status:** Built, and tested with a real Keycloak on disposable machines; not used in production

**Owner:** Witness Platform Operations

Keycloak keeps everybody's accounts, passwords and second factors in a database of its own. An old
copy of it has passwords that were replaced, sessions that ended and people who were removed, and it
signs them in as if nothing had happened. This is how such a copy is recognised, and made safe.

Nothing here authorises a restoration, a migration or a deployment in production. Each needs the
founder's authorisation. Witness's own database comes first:
[database release gates](DATABASE_RELEASE_GATES.md).

## What is done, tested and outstanding

"Keycloak tests" are `identity-recovery.live.test.ts`: Keycloak 26.0.8, PostgreSQL 16, the real
scripts and commands, and the built API. "Rehearsal" is `scripts/release/rehearse_recovery.py`, with
the pilot's own Compose file. Every pull request must pass both.

| Safeguard                                                                                                      | Implemented                | Tested by                                                                                                                                   | Outstanding before production                                      |
| -------------------------------------------------------------------------------------------------------------- | -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| Backups of Keycloak are only ever encrypted                                                                    | Yes                        | Keycloak tests; rehearsal; `deploy.test.py`                                                                                                 | A real certificate, and somebody else who keeps its key            |
| A copy has the same accounts, ids, credentials, roles, clients and realm settings                              | Yes                        | Keycloak tests: ten tables compared, content and all                                                                                        | The real amount of data                                            |
| Only a backup that is on record is restored, unchanged, and with its own key                                   | Yes                        | Keycloak tests: altered, unknown, from before enrolment, wrong key                                                                          | None known                                                         |
| Keycloak cannot connect to what was restored before it is reconciled                                           | Yes                        | Keycloak tests; rehearsal, with a lost host                                                                                                 | None known                                                         |
| Nobody signs in unless Keycloak's database is proven to be the current one, and the sign-in happened there     | Yes                        | Keycloak tests: restored, put back, ahead, another copy, unreachable                                                                        | None known                                                         |
| Removed, disabled and deleted identities stay closed                                                           | Yes                        | Keycloak tests; rehearsal                                                                                                                   | None known                                                         |
| Keycloak disables or deletes an identity only once the archive has it, also when it is done directly there     | Yes                        | Keycloak tests, with the archive out of reach and Witness stopped; rehearsal                                                                | None known                                                         |
| That ends the identity's Witness sessions, before Keycloak says that it is done                                | Yes                        | Keycloak tests                                                                                                                              | None known                                                         |
| A second factor that was taken away or replaced does not come back                                             | Yes                        | Keycloak tests                                                                                                                              | None known                                                         |
| Keycloak changes an address, a second factor or the rules only once the archive knows that it is about to      | Yes                        | Keycloak tests, with the archive out of reach and Witness stopped                                                                           | None known                                                         |
| If the host is lost before the outcome is in the archive, that identity is locked, or everybody for the rules  | Yes                        | Keycloak tests: both killed in the middle, during an outage of the archive too                                                              | Who may unlock it: see [limits](#limits)                           |
| A second factor that was set up or demanded after the backup is still needed, for one person or for all        | Yes                        | Keycloak tests                                                                                                                              | People whose second factor the backup lacks: see [limits](#limits) |
| Old passwords, reset links, browsers and Witness sessions open nothing                                         | Yes                        | Keycloak tests                                                                                                                              | None known                                                         |
| Whoever has a recycled address gets a new identity, and nothing of the old one                                 | Yes                        | Keycloak tests                                                                                                                              | None known                                                         |
| Someone who has only the mailbox does not get past a second factor, nor replaces it                            | Yes, always                | Keycloak tests, with an authenticator app's codes                                                                                           | None known                                                         |
| No account for testing in any deployment                                                                       | Yes                        | Keycloak tests; `keycloak-theme.test.ts`; rehearsal                                                                                         | An older installation has to delete its own                        |
| The operator is told that nobody can sign in                                                                   | Yes                        | Without a mail server                                                                                                                       | A real address, and a message received                             |
| Backups leave the host, are verified there, and end                                                            | [Yes](BACKUP_LIFECYCLE.md) | Rehearsal: recovered from the store alone                                                                                                   | The store. Periods are provisional                                 |
| While it is enrolled for the first time nothing changes at Keycloak, so a host can be lost at any moment of it | Yes: [the hold](#the-hold) | Keycloak tests: lost before, halfway through and after the enrolment, and released too early; `deploy.test.py`; rehearsal, without the loss | A run on the production host                                       |
| Staff-assisted recovery                                                                                        | No                         | No                                                                                                                                          | Deferred by the founder                                            |
| A recovery on a real host, with real people                                                                    | No                         | No                                                                                                                                          | A drill, and the founder's authorisation                           |

## How a copy is recognised

- **Both databases count together.** Every five seconds, and at every sign-in, Witness's database
  and Keycloak's take the next number. A copy that was put back is behind.
- **Keycloak's has a seal** that holds only for that database on that server. A restored dump is
  another database, so it has none.
- **Each sign-in is asked about.** When somebody comes back from Keycloak, Witness asks the database
  whether that session and that identity are in it. A Keycloak that runs on another copy cannot sign
  anybody in.
- **Not being able to tell is a no.** The pages say that signing in is closed for now, `/ready` is
  not `ok`, and after a minute the operator is told. Whoever is signed in already stays so.

Witness does this with a database role that may only call a few functions, and can read no account,
password or key.

## How changes at Keycloak are kept

Triggers in Keycloak's database work the same whoever makes the change: an administrator in
Keycloak's console, its API, the person themselves, or SQL.

- **Disabling or deleting an identity waits for the archive.** Witness sees that it is about to
  happen, ends that identity's sessions, sends it to the
  [security archive](DATABASE_RELEASE_GATES.md#an-api-serves-only-the-current-database), and only
  then does Keycloak go on. This takes a second or two. If it cannot be confirmed in 14 seconds,
  **Keycloak refuses it** with an error such as "Could not update user!", and the identity is still
  enabled there. If Witness was running it has closed it on its own side already, and keeps it so.
  Do it again once the archive can be reached.
- **In an emergency, suspend the account in Witness.** That is in force at once, whatever the
  archive does. Or stop Keycloak: then nobody signs in.
- **Changing an address, a second factor or the rules waits too.** The rules are the steps of
  signing in, what is asked of everybody, and the realm's policies. Witness first puts it in the
  archive that this identity, or the rules, are about to change. Only then does Keycloak go on, a
  second or two later, or **refuse it** after 14 seconds. That goes for somebody who sets up their
  own authenticator app as well. What came of it follows within about five seconds. Only ids and
  hashes.
- **If the host is lost in those seconds**, the archive says that something was changing and not
  what. A recovery then locks that identity, or everybody if it was the rules
  ([what it does](#what-it-does)). It never guesses.
- **Enabling an identity again**, and registering, wait for nothing. If that is lost, the identity
  stays closed. Enabling brings back no session.
- **An upgrade of Keycloak changes the rules**, so it needs Witness to be running.

## The hold

Until it is enrolled nobody hears of what changes at Keycloak, and until a backup from after that
was verified, the only one known to be good is from before. So an upgrade from an installation
without all this begins with a hold, and `deploy.sh` does it itself:

1. **Before its first backup**, `hold-identity.js` puts triggers on Keycloak's own tables that
   refuse every change to an account, credential, role, client or rule, whoever makes it. **People
   go on signing in.** They cannot register, or change a password, an address or a second factor,
   and no administrator can change anything either. It refuses if something is wrong that the
   enrolment would refuse later.
2. It backs up both databases, migrates, and enrols. The hold is in the backup, and the enrolment
   carries its id into the security archive. That is how a copy from under it can be recovered
   later: nothing had changed since.
3. It backs up both again. **When somebody outside production has verified those**, run:

   ```bash
   WITNESS_COMPOSE=1 bash scripts/ops/release-identity.sh <evidence folder>
   ```

   It checks their signed receipts, that both backups are from after the enrolment, on record and
   still locked, that both databases know of the same identities and rules, and that the triggers
   that wait for the archive are in place. If anything is missing it changes nothing. It is recorded
   as `identity_provider.released`.

- **After four hours the operator is reminded** that it is still held, and again every four hours.
  How long it takes depends on whoever verifies, so arrange that before a release.
- **If the host is lost meanwhile**, recover [as always](#recovering), from whichever backup there
  is. One from under the hold counts as well after the enrolment as before it. If only Keycloak's
  database is lost, or Witness's, the same holds.
- **If a release fails before it migrates**, `deploy.sh` lets go of it. If that fails too, it says
  so: `node dist/operations/hold-identity.js --abandon`. Once the enrolment has begun this is
  refused.
- **Somebody who must be shut out meanwhile** is suspended in Witness, which is in force at once and
  in the archive as soon as Witness is enrolled. Or stop Keycloak.
- Whoever has administrator rights in PostgreSQL can take the triggers off. The release is refused
  then until the hold is put back.
- **A new kind of password hashing** in Keycloak's settings would make it store a password again
  when somebody signs in, and that would be refused. Do not change it just before an upgrade.

A new installation is held too, from its first enrolment until its first verified backups. Create
the first accounts at Keycloak before it, or after the release.

## Setting it up

1. **A certificate**, the same one as for Witness's own backups. Two people keep its key and its
   passphrase apart ([how it is made, kept and changed](BACKUP_LIFECYCLE.md#keys)). Only the
   certificate goes to the production host, as `WITNESS_BACKUP_CERTIFICATE`.

2. **`WITNESS_IDENTITY_DATABASE_URL`**, with a role and password that are used for nothing else, as
   in [`.env.example`](../../deployments/cloud-managed/.env.example). The role is made in the next
   step.

3. **[Hold](#the-hold) it, back it up, and enrol it**, once, after Witness's own database and with
   Keycloak running. `deploy.sh` does this together with the first enrolment
   (`WITNESS_FIRST_ENROLMENT`). By hand, with `admin` standing for a PostgreSQL administrator's URL
   of Keycloak's database, set for this command only and never in `.env`:

   ```bash
   WITNESS_IDENTITY_ADMIN_DATABASE_URL=<admin> node dist/operations/hold-identity.js
   scripts/ops/identity-backup.sh <folder>
   WITNESS_IDENTITY_ADMIN_DATABASE_URL=<admin> node dist/operations/enrol-identity.js --describe
   WITNESS_IDENTITY_ADMIN_DATABASE_URL=<admin> node dist/operations/enrol-identity.js \
     --in-use <lastActivity from above>
   ```

   It is refused while Keycloak has the two old test accounts, or lets a reset link past a second
   factor. A new installation has neither. For an older one, delete the accounts, stop Keycloak, and
   run it again: it sets the rule itself.

   This says "this is the Keycloak in use". It cannot be done twice, and is no way around a
   recovery.

4. **Take a backup of both, have it verified, and [release](#the-hold) it.** `deploy.sh` takes it
   itself. A backup from before the hold can be restored only as long as Keycloak was not enrolled,
   for an upgrade that failed, and never after. `scripts/pilot/backup.sh` writes both databases,
   encrypted, and sends them [off the host](BACKUP_LIFECYCLE.md).

## Recovering

After Keycloak's database was restored, or Witness's, or both. Written down, it takes these steps;
nobody has measured how long it takes on a real host.

1. **Stop Keycloak and the API.** Keep the damaged databases.
2. **If Witness's own database was lost or restored too, recover that first**, all the way
   ([how](DATABASE_RELEASE_GATES.md#recovering-after-any-restoration)). What follows refuses until
   then.
3. **If Keycloak's was lost, restore it.** From the top of the checkout, with the key brought for
   this and taken away again afterwards:

   ```bash
   WITNESS_COMPOSE=1 scripts/ops/identity-restore.sh <keycloak-….dump.cms> <backup.key>
   ```

   It asks for the key's passphrase. If the key is the wrong one, it says which certificate is
   needed.

   The database that was there is kept, closed, under another name. If anything fails, it is put
   back. Skip this step if only Witness's own was recovered.

4. **Reconcile it**, with the release that will serve it:

   ```bash
   WITNESS_IDENTITY_ADMIN_DATABASE_URL=<admin> node dist/operations/recover-identity.js
   ```

5. **If the result says `"copy":"restored"`, make a new administrator** while Keycloak is still
   stopped, with a name that was not used before. Then put both in `.env`, as `KEYCLOAK_ADMIN` and
   `KEYCLOAK_ADMIN_PASSWORD`, for the scripts that need them:

   ```bash
   docker compose … run --rm -e NEW_PASSWORD keycloak bootstrap-admin user \
     --username <name> --password:env NEW_PASSWORD
   ```

6. **Start Keycloak, then the API.** `/ready` has to say `ok`. Check that Keycloak
   [sends email](KEYCLOAK_RECOVERY_EMAIL.md): without it nobody gets back in. `canSendEmail` in the
   result only says whether a mail server is set.
7. **Tell people to choose a new password** with "Forgot password", and that they need the second
   factor they had. Then sign in, and open one session.
8. **Take a new backup.** Remove the key from the host. Once nothing is missing, drop the database
   that was set aside: it has everybody's old credentials.

### What it does

| Where the copy came from                                                     | `copy`     | What happens                                       |
| ---------------------------------------------------------------------------- | ---------- | -------------------------------------------------- |
| It was in use until the end, and only Witness's own database was recovered   | `current`  | People sign in again, with the passwords they have |
| A backup, a disk snapshot, or anything that cannot be proven to be the above | `restored` | Everything below                                   |

- **Everybody's password is removed**, because Keycloak does not say which were replaced since.
- **Second factors are compared with those that Witness knew last.** One that was taken away or
  replaced since is removed (`secondFactorsRevoked`). The others stay, and are asked for before a
  new password can be chosen.
- **Whoever has a second factor that the backup lacks is disabled** (`secondFactorsMissing`), or
  their mailbox alone would open the account. They keep their address. Whoever was told to set one
  up is told again.
- **Whoever was changing when the host was lost is locked** (`unsettled`): the address or a second
  factor in the backup may be one that was just taken away. They are disabled, lose every
  credential, and keep their address, so that nobody else gets it.
- **If the rules for signing in are not known to be the last ones** (`signInRulesDiffer`), the whole
  realm is switched off: nobody signs in, registers or chooses a password. Everybody will also need
  a second factor. Witness knows only that the rules differ, not how. With Keycloak and the API
  running, an administrator of Keycloak compares them with the last export, puts them right, takes
  back the demand if it is not meant, and then **enables the realm**.
- **Identities that may not come back are closed**, and lose their address: those removed from a
  Witness account (`retired`), those disabled or deleted at Keycloak since (`revoked`), those whose
  address is not the one that Witness knew last (`addressesInDoubt`), and those that Witness never
  heard of (`unheard`).
- **All sessions end**, at Keycloak and in Witness, and Keycloak makes new keys, so older links in
  emails, remembered browsers and tokens are worth nothing.
- **Every administrator of Keycloak is switched off**, roles and groups are taken away, client
  secrets are replaced, and clients that Witness does not know are switched off. Its own is set as
  the release is configured.
- **Accounts keep their ids.** No sign-in is ever moved to another account, and nothing is linked
  because an address matches.

Both databases record it, the audit history as `identity_provider.recovered` with the counts above.

### It refuses

and signing in stays closed, when Witness's own database is not the current one or not recovered;
when the archive holds a later history; when Keycloak still answers, or is connected; when the copy
is from before the hold that preceded its enrolment, from another installation, or not on record;
when it is not of Keycloak 26.0; and when Keycloak signs people in through another provider or
directory. There is no option to go on without. If it fails half way, run it again.

## Limits

- **Everybody chooses a new password** after a restored backup. That depends on email, and takes
  them time.
- **An identity that was registered after the backup is gone.** The person's Witness account is
  still there, and nobody can sign in to it. Registering the same address again gives a new identity
  that opens nothing. The result counts them as `signInsMissing`. The same is so for
  `addressesInDoubt`, even if the address was changed rightfully. **There is no way back for them
  yet.** It waits for staff-assisted recovery (R-23).
- **The same is so for `secondFactorsMissing`.** An administrator of Keycloak can enable such an
  identity again, but it then has no second factor. How somebody proves who they are for that is not
  decided, so do not do it before it is.
- **The same is so for `unsettled`.** It is whoever changed their address or second factor in the
  last seconds before the host was lost, also when the change was harmless.
- **What was changed in the last seconds has to be done again.** The archive says that there was a
  change, so nothing that was revoked comes back, but the change itself is gone.
- **While the archive or Witness is away, nobody can disable an identity at Keycloak**, nor change
  an address, a second factor or the rules, not even their own. That is meant.
  [What to do instead](#how-changes-at-keycloak-are-kept).
- **A recycled mailbox that nobody was told of is not noticed.** If somebody left, was never removed
  anywhere, and their mailbox is now another person's, that person can choose a new password, as
  they can without any recovery (R-23).
- **Realm settings are as in the backup**, apart from those listed above. For themes, languages,
  events and the mail server nothing says that they differ. If they were changed since, compare them
  with what `scripts/pilot/export-keycloak-config.sh` wrote then.
- **A second factor means codes from an authenticator app.** A security key is kept, but Keycloak's
  own pages do not ask for one as they are set up here. **Whoever lost their authenticator needs an
  administrator of Keycloak**, also when they know their password.
- **It writes to Keycloak's tables**, so it works with 26.0 only, and with sessions kept in the
  database, as that release does by default. An upgrade of Keycloak needs these tests to pass first.
- **PostgreSQL's administrator is trusted**, and so is whoever has the host or Keycloak's own
  database role: they could write a seal, or take the triggers off.
- **A copy on record is trusted for what it holds.** Someone who could change accounts at Keycloak
  before the backup is in it, unless Witness knew better.
- **How long backups are kept** is [provisional](BACKUP_LIFECYCLE.md), until legal and data
  governance review, and the store they go to is not provisioned.
