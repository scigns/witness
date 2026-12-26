# Identity entry runbook

**Status:** Implemented and deployed; production email delivery is configured; recovery acceptance
remains pending

**Owner:** Witness Platform Operations

Witness delegates credentials to Keycloak. The application does not store passwords or implement a
parallel reset system.

## User-facing entry points

The production sign-in page is:

`https://app.buildwithwitness.com/signin`

It exposes:

- **Sign in** — normal OIDC authorization-code-with-PKCE;
- **Forgot password?** — provider-native Keycloak reset-credentials flow;
- **New to Witness? Create account** — provider-native Keycloak registration flow.

The API routes are `GET /api/v1/auth/login`, `GET /api/v1/auth/forgot-password`, and
`GET /api/v1/auth/register`. They only redirect to the configured OIDC provider; they do not accept
passwords or create platform authority.

## Keycloak realm settings

The versioned realm definition enables `registrationAllowed`, `resetPasswordAllowed`, and
`verifyEmail`. On an existing production realm, these settings must be applied through the approved
Keycloak administration mechanism; importing the file does not overwrite an already-initialised
realm.

Password reset and email verification require Keycloak SMTP to be configured through the production
secret/configuration process. Never place SMTP credentials in Witness source, logs, or this runbook.
Production Brevo SMTP transport over port 2525 has been demonstrated through STARTTLS, authenticated
submission, and provider acceptance. End-to-end mailbox delivery remains a human acceptance step.

The canonical controlled recovery identity is `hello@buildwithwitness.com`. This is a Cloudflare
Email Routing alias forwarding to the approved destination; it is not an independent mailbox.
Do not use or document `witness-test@buildwithwitness.com` as a recovery identity unless that address
is explicitly provisioned in a future controlled test environment.

The expected sender is an approved Witness system identity such as `hello@buildwithwitness.com` or
another deployment-approved sender configured in Keycloak SMTP. Sender identity and
recovery-recipient identity are distinct concerns and must not be inferred from one another.

The realm definition also sets `"emailTheme": "witness"`
(`infrastructure/docker/keycloak-theme/witness/`), which rebrands these emails to the Brand Book —
see `docs/brand/EMAIL_SYSTEM.md` for what was changed and how it was verified against a real
Keycloak instance. Like the settings above, this has no effect on an already-initialised production
realm until applied through the same approved Keycloak administration mechanism.

## Witness linking rules

After a verified OIDC callback, Witness links the identity only to an existing invited Witness user.
Self-registration therefore creates an identity at Keycloak but does not grant access to an existing
Witness organisation. An uninvited user receives a safe message explaining that an administrator
must grant organisation access; matching an email domain never auto-joins an organisation.

Someone signed in can link a second identity to their own account from My profile. Witness asks
Keycloak for a fresh password both to start and to finish, and relies on the `auth_time` claim in the
ID token to know that it did. If a realm omits that claim, nobody can add or remove a sign-in. The
versioned realm sends it. Once a sign-in is marked personal, only a personal one can change them.

Someone who says that their personal workspace or another organisation has disappeared is probably
signed in with their work sign-in. Ask them to use their personal one. With only a work sign-in, a
personal workspace stays closed until they set up a personal one in My profile. Do not mark a
sign-in as personal for them.

If the profile page says that their personal sign-in has no verified address separate from work, they
changed its address at Keycloak to one at work, or one not verified yet. They set a separate address
there, verify it and sign in again. Nothing has been deleted, and nobody can do this for them here.

Witness needs the `email` and `email_verified` claims in the ID token. If a realm stops sending
either, people can still sign in, but Witness sends them nothing and takes up no invitation until it
is back. Look for `identity_link.address_withheld` in the audit trail.

Operators must not link or unlink identities, change where Witness writes to someone, or move a
personal workspace in the database. Someone who has lost every sign-in cannot be let back in yet:
there is no approved procedure. Say so, record the request, and change nothing. Their workspace stays
as it is.

An invitation to a workspace is refused with "Witness cannot confirm who reads this address at
present" when an account has the address and the provider does not vouch for it now. Ask the person
to sign in with it again, or for another address. If someone's invitation stays on hold after they sign
in, they probably used another sign-in: they need the one with the address it was sent to.

After somebody removes a sign-in:

- Keycloak still has that identity and will still send it reset emails when asked. It opens no Witness
  account ever again, and shows "This sign-in was removed from a Witness account".
- Administrators see no address for that person, and inviting the removed address is refused with
  "Whoever used this address with Witness has removed it". Ask the person for the one they use now.
  After 90 days the address can be invited for somebody new, or after the number of days set in
  `WITNESS_REMOVED_ADDRESS_QUARANTINE_DAYS` when it was removed. There is no way to clear it earlier.
- The new person cannot use the old Keycloak identity, whatever its password is now, and Keycloak will
  not register the same address twice. So the old one has to be deleted at Keycloak first. That needs
  the same approval as any identity change: confirm that the address was removed in Witness, and that
  the organisation has given the mailbox to somebody new. They then register and verify it themselves.
- Their pending invitations at that address have ended. Send them again to the one they use now.
- Do not roll the API back to a release from before second sign-ins. See
  [the deployment and recovery plan](SECOND_SIGN_IN_MIGRATION.md).

No registration or password reset can grant an organisation role, platform role, or
`payment:settle` authority.

## Controlled production recovery acceptance

Use `hello@buildwithwitness.com` for the controlled human acceptance flow unless a separately approved
synthetic identity has been provisioned.

1. Open the production sign-in page.
2. Use **Create account** if the identity does not exist, or **Forgot password?** if it does.
3. Confirm the generic recovery response does not disclose whether an account exists.
4. Confirm the recovery email reaches the forwarding destination for `hello@buildwithwitness.com`.
5. Open the reset link without copying the link or token into logs, issues, chat, or test output.
6. Set a test-only password.
7. Sign in through the normal production OIDC flow.
8. Confirm the previous password is rejected where applicable.
9. Confirm the used reset link cannot be replayed.
10. Record only PASS/FAIL evidence and safe correlation identifiers; never record credentials,
    authorization codes, reset tokens, or the reset URL.

Human acceptance is not complete until receipt, reset-link use, password change, post-reset login,
and replay rejection have all been observed.

## Current operator onboarding

For `hello@buildwithwitness.com`:

1. Open the production sign-in page.
2. Use **Create account** if the identity does not exist, or **Forgot password?** if it does.
3. Complete Keycloak email verification and normal OIDC sign-in.
4. Have an administrator invite the resulting email to the required organisation, if needed.
5. Verify the Witness account is active and linked before using the separately approved platform
   role recovery procedure.

Platform recovery remains an explicit operator command and is never triggered by sign-in or account
creation.
