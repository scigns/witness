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
scripts and commands, and the built API. "Rehearsal" is `scripts/release/rehearse_recovery.py`,
with the pilot's own Compose file. Every pull request must pass both.

| Safeguard                                                                                                  | Implemented                | Tested by                                                            | Outstanding before production                                    |
| ---------------------------------------------------------------------------------------------------------- | -------------------------- | -------------------------------------------------------------------- | ---------------------------------------------------------------- |
| Backups of Keycloak are only ever encrypted                                                                | Yes                        | Keycloak tests; rehearsal; `deploy.test.py`                          | A real certificate, and somebody else who keeps its key          |
| A copy has the same accounts, ids, credentials, roles, clients and realm settings                          | Yes                        | Keycloak tests: ten tables compared, content and all                 | The real amount of data                                          |
| Only a backup that is on record is restored, unchanged, and with its own key                               | Yes                        | Keycloak tests: altered, unknown, from before enrolment, wrong key   | None known                                                       |
| Keycloak cannot connect to what was restored before it is reconciled                                       | Yes                        | Keycloak tests; rehearsal, with a lost host                          | None known                                                       |
| Nobody signs in unless Keycloak's database is proven to be the current one, and the sign-in happened there | Yes                        | Keycloak tests: restored, put back, ahead, another copy, unreachable | None known                                                       |
| Removed, disabled and deleted identities stay closed                                                       | Yes                        | Keycloak tests                                                       | Changes at Keycloak while Witness is down: see [limits](#limits) |
| Old passwords, reset links, browsers and Witness sessions open nothing                                     | Yes                        | Keycloak tests                                                       | None known                                                       |
| Whoever has a recycled address gets a new identity, and nothing of the old one                             | Yes                        | Keycloak tests                                                       | None known                                                       |
| Someone who has only the mailbox does not get past a second factor                                         | After a recovery           | Keycloak tests, with an authenticator app's codes                    | [Ordinary password resets](#found-on-the-way)                    |
| The operator is told that nobody can sign in                                                               | Yes                        | Without a mail server                                                | A real address, and a message received                           |
| Backups leave the host, and end                                                                            | [Yes](BACKUP_LIFECYCLE.md) | Rehearsal: recovered from the store alone                            | The store. Periods are provisional                               |
| Staff-assisted recovery                                                                                    | No                         | No                                                                   | Deferred by the founder                                          |
| A recovery on a real host, with real people                                                                | No                         | No                                                                   | A drill, and the founder's authorisation                         |

## How a copy is recognised

- **Both databases count together.** Every five seconds, and at every sign-in, Witness's database
  and Keycloak's take the next number. A copy that was put back is behind.
- **Keycloak's has a seal** that holds only for that database on that server. A restored dump is
  another database, so it has none.
- **Each sign-in is asked about.** When somebody comes back from Keycloak, Witness asks the database
  whether that session and that identity are in it. A Keycloak that runs on another copy cannot
  sign anybody in.
- **Not being able to tell is a no.** The pages say that signing in is closed for now, `/ready` is
  not `ok`, and after a minute the operator is told. Whoever is signed in already stays so.

Witness does this with a database role that may call four functions, and can read no account,
password or key. Triggers in Keycloak's database note which identities were disabled, deleted or
given another address, as ids and hashes. Witness takes these every five seconds, and sends them to
the [security archive](DATABASE_RELEASE_GATES.md#an-api-serves-only-the-current-database).

## Setting it up

1. **A certificate**, made by whoever will keep the key, on a machine of theirs:

   ```bash
   openssl req -x509 -newkey rsa:4096 -days 730 -subj "/CN=witness-identity-backup" \
     -keyout identity-backup.key -out identity-backup.crt
   ```

   Only `identity-backup.crt` goes to the production host, as `WITNESS_BACKUP_CERTIFICATE`. Keep the
   key, and its passphrase, for as long as any backup that was encrypted for it. **If it is lost, so
   are those backups.** Backups stop when the certificate runs out, so replace it before.

2. **`WITNESS_IDENTITY_DATABASE_URL`**, with a role and password that are used for nothing else,
   as in [`.env.example`](../../deployments/cloud-managed/.env.example). The role is made in the
   next step.

3. **Enrol it**, once, after Witness's own database and with Keycloak running. `deploy.sh` does this
   together with the first enrolment (`WITNESS_FIRST_ENROLMENT`). By hand, with `admin` standing for
   a PostgreSQL administrator's URL of Keycloak's database, set for this command only and never in
   `.env`:

   ```bash
   WITNESS_IDENTITY_ADMIN_DATABASE_URL=<admin> node dist/operations/enrol-identity.js --describe
   WITNESS_IDENTITY_ADMIN_DATABASE_URL=<admin> node dist/operations/enrol-identity.js \
     --in-use <lastActivity from above>
   ```

   This says "this is the Keycloak in use". It cannot be done twice, and is no way around a
   recovery.

4. **Take a backup.** One from before enrolment can never be recovered. `scripts/pilot/backup.sh`
   writes both databases, encrypted, and sends them [off the host](BACKUP_LIFECYCLE.md).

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
   WITNESS_COMPOSE=1 scripts/ops/identity-restore.sh <keycloak-….dump.cms> <identity-backup.key>
   ```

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
  Second factors stay, and are asked for before a new password can be chosen.
- **Identities that may not come back are closed**, and lose their address: those removed from a
  Witness account (`retired`), those disabled or deleted at Keycloak since (`revoked`), and those
  whose address is not the one that Witness knew last (`addressesInDoubt`).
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
when the archive holds a later history; when Keycloak still answers, or is connected; when the
copy is from before enrolment, from another installation, or not on record; when it is not of
Keycloak 26.0; and when Keycloak signs people in through another provider or directory. There is
no option to go on without. If it fails half way, run it again.

## Limits

- **Everybody chooses a new password** after a restored backup. That depends on email, and takes
  them time.
- **An identity that was registered after the backup is gone.** The person's Witness account is
  still there, and nobody can sign in to it. Registering the same address again gives a new
  identity that opens nothing. The result counts them as `signInsMissing`. The same is so for
  `addressesInDoubt`, even if the address was changed rightfully. **There is no way back for them
  yet.** It waits for staff-assisted recovery (R-23).
- **What happens at Keycloak while Witness is stopped, or in the last few seconds, may not reach
  the archive.** If the host is lost right then, an identity that was disabled or deleted there
  comes back enabled, without a password. Whoever still reads its mailbox could choose one. So
  take access away in Witness, which waits for the archive, and not only at Keycloak.
- **A recycled mailbox that nobody was told of is not noticed.** If somebody left, was never
  removed anywhere, and their mailbox is now another person's, that person can choose a new
  password, as they can without any recovery (R-23).
- **Realm settings are as in the backup**, apart from those listed above: sign-in rules, themes,
  times and the mail server. If they were changed since, compare them with what
  `scripts/pilot/export-keycloak-config.sh` wrote then.
- **A second factor means codes from an authenticator app.** A security key is kept, but
  Keycloak's own pages do not ask for one as they are set up here. Whoever lost both password and
  authenticator needs an administrator of Keycloak.
- **It writes to Keycloak's tables**, so it works with 26.0 only, and with sessions kept in the
  database, as that release does by default. An upgrade of Keycloak needs these tests to pass first.
- **PostgreSQL's administrator is trusted**, and so is whoever has the host: they could write a
  seal.
- **A copy on record is trusted for what it holds.** Someone who could change accounts at Keycloak
  before the backup is in it, unless Witness knew better.
- **How long backups are kept** is [provisional](BACKUP_LIFECYCLE.md), until legal and data governance
  review, and the store they go to is not provisioned.

## Found on the way

These are so without any recovery, and are not changed here.

- **An ordinary password reset gets around the second factor.** As Keycloak comes, whoever follows
  the link may set up another authenticator. A recovery changes that, as the first restoration
  would otherwise hand every account to its mailbox. For every other installation it is a decision
  about how people get back in when they lose their phone, so it is the founder's.
- **`witness-realm.json` makes two test accounts** in every installation, production too, with the
  password in `WITNESS_REALM_SEED_PASSWORD`. They open nothing in Witness, unless somebody invites
  their addresses.
