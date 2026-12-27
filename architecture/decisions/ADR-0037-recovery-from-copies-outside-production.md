# ADR-0037: Recover from copies outside production, and say so only when all of it is back

|                        |                                                                                            |
| ---------------------- | ------------------------------------------------------------------------------------------ |
| **Status**             | Proposed                                                                                   |
| **Date**               | 2026-12-27                                                                                 |
| **Deciders**           | Founder (governance decisions below); Engineering (the rest), pending founder ratification |
| **Consulted**          | The founder's reviews of pull requests 310 to 314                                          |
| **Informed**           | Architecture, Security, Operations                                                         |
| **Supersedes**         | —                                                                                          |
| **Related**            | ADR-0009, ADR-0011, ADR-0013, ADR-0036; R-17, R-20, R-23                                   |
| **Principles engaged** | P1, P3, P6                                                                                 |

## Context

Witness keeps its state in three places: its own database, the identity provider's, and, in the
`hybrid` profile, a file store. A backup of any of them is from before some people left, withdrew
consent or had something erased. Each can be lost without the others, and be brought back to another
moment than they are.

An independent review of the first version found six ways in which a recovery could still lose a
decision, or look finished when it was not. This records how it works, those corrections included.

Nothing here is provisioned or in use. It is software, tested on disposable machines.

## Decision

1. **What takes access, consent or content away is written outside the host before anybody is told
   that it is done**, to an archive that production cannot change. Every recovery applies it again.
2. **Backups are encrypted for a key that production does not have**, and count as good only once
   somebody outside production has read them where they are kept and signed for it.
3. **The identity provider is held still while it is enrolled.** From before the backup that
   precedes an upgrade until backups of both databases from after it were verified, its own database
   refuses every change. So whichever copy is recovered meanwhile is what was in use.
4. **Stored files are read to their end again, periodically**, whether or not a good copy exists, a
   limited amount each night. One that is not what was stored is served to nobody.
5. **After a recovery everything in the file store is accounted for**, also what is of organisations
   that the database does not know. What a confirmed erasure was to remove is removed, by the
   archive's word. Whatever else has no record goes into quarantine: it stays where it is, no record
   can ever be given its name, and a person decides about it. **Nothing else is deleted
   automatically.**
6. **Each kept database backup is checked together with the file copies that it needs**, for as long
   as it is kept, and not only the newest.
7. **A recovery of files is complete or it is not.** Until every file is there and compared, the
   command fails, the operator is reminded, and people see which files are missing, altered or not
   compared yet.

### What the founder decided

On 27 December 2026. These are decisions, not things that were done.

- AWS S3 is the preferred first store for backups, subject to data residency and governance
  approval. Which store is used stays a setting, and a `sovereign` deployment keeps to its own.
- The backup store and the security archive have separate credentials and administrators, from each
  other and from production.
- Private keys are kept offline by independent custodians, and a recovery takes two people.
- 750 days for copies of files is provisional, as are all periods, until the legal and data
  governance review.
- Staff-assisted recovery stays unbuilt, and R-23 partly mitigated.

## Options considered

- **Enrol first and take the backup afterwards, without a hold.** Rejected: a host lost in between
  leaves only a backup from before, and nothing says whom somebody disabled since.
- **Stop the identity provider for the upgrade.** It is simpler, and what an operator can still do.
  Rejected as the rule: nobody could sign in until somebody outside production had verified a
  backup, which can take a day.
- **Verify each file whenever somebody opens it.** Done after a recovery only. As the rule it would
  read everything twice, and never find damage in what nobody opens.
- **Delete files without a record after a recovery.** Rejected: they may be all that is left of
  uploads from after the backup, and that cannot be undone.
- **Move them to another bucket.** Rejected for now: it needs another right to delete, and a move
  that breaks off can lose one.

## Consequences

### Positive

- A host can be lost at any moment of an upgrade.
- Damage that keeps a file's size is found while a good copy exists.
- A recovery that lacks something cannot be taken for one that is finished.

### Negative

- **From the start of the first upgrade until its backups are verified, nobody can register or
  change a password, address or second factor.** How long that is depends on people outside
  production.
- The nightly run reads part of the file store, which takes time and may cost money.
- Quarantined files stay, and may hold personal content, until somebody decides about them.
- Erased content stays in older, encrypted backups until the last of them ends:
  [how long](../../docs/operations/STORED_FILE_RECOVERY.md#erased-content-in-older-backups).

### Risks accepted

- Up to 24 hours of ordinary work can be lost with a host, provisionally and for the pilot.
- Whoever takes the host over while it runs can read what is on it, and send false entries.
- That there are two custodians, and that somebody verifies, are rules for people.

## Compliance and enforcement

Tests with real databases and a real Keycloak, and a rehearsal of the whole recovery with the images
that would be released, run on every pull request. The API refuses to serve a database that was
restored and not recovered. Retention, separate administration and key custody are checked where the
software can see them, and otherwise not enforced by it.

## Reversal

Journal entries of a new kind cannot be read by an older release, so roll forward. Look at this
again after the legal review of the periods, after the first drill on a real host, and when it is
known how long verification takes.

## References

[Database release gates](../../docs/operations/DATABASE_RELEASE_GATES.md),
[identity provider](../../docs/operations/IDENTITY_PROVIDER_RECOVERY.md),
[backups](../../docs/operations/BACKUP_LIFECYCLE.md),
[stored files](../../docs/operations/STORED_FILE_RECOVERY.md).
