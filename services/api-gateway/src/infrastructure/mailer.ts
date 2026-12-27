import { Inject, Injectable, Logger } from '@nestjs/common';
import nodemailer from 'nodemailer';

import type { WitnessConfig } from '@witness/config';

import type { OperatorAlert } from '../observability/operator-alerts.service.js';
import { WITNESS_CONFIG } from '../tokens.js';

export interface InvitationMail {
  readonly to: string;
  readonly organisationName: string;
  readonly invitedEmail: string;
  readonly role: string;
  readonly activationUrl: string;
}

export interface WorkspaceInvitationMail {
  readonly to: string;
  readonly organisationName: string;
  readonly workspaceName: string;
  readonly inviterDisplayName: string;
  readonly role: string;
  readonly invitationUrl: string;
  readonly expiresAt: Date;
  readonly message: string | null;
}

/** The subject, and then what it says. */
const OPERATOR_ALERTS: Readonly<Record<OperatorAlert, readonly [string, ...string[]]>> = {
  closed: [
    'Witness has closed itself',
    'Witness answers nobody at the moment, because it cannot vouch for its database: the security',
    'archive could not be reached for too long, or this is a copy that was not recovered. The',
    'log of the API says which. Nothing was changed, and there is no way to open it by force.',
  ],
  archive_unreachable: [
    'Witness cannot reach its security archive',
    'Witness still answers. If this lasts it closes itself, after the time that is configured.',
    'Until then nobody is told that a revocation, a withdrawal or a deletion is final.',
  ],
  sign_in_closed: [
    'Nobody can sign in to Witness',
    'The identity provider cannot be relied on: its database is not the current one, was restored',
    'and not reconciled, or cannot be reached. The log of the API says which. Whoever is signed in',
    'already goes on. There is no way to open it by force.',
  ],
  backups_overdue: [
    'No backup of Witness has left its host for more than a day',
    'Witness still answers. If its host were lost now, everything since the last backup would be',
    'lost too. Look at what scripts/pilot/backup.sh said when it last ran, or whether it ran.',
  ],
  backups_unverified: [
    'Nobody has verified a recent backup of Witness',
    'Witness still answers, and its backups leave the host. Nobody outside production has read one',
    'from the last two days to its end and signed for it, so nobody knows that they can be used.',
    'Look at what inspect-backups.js said where the backups are looked after, or whether it ran.',
  ],
  backups_current: [
    'Backups of Witness leave its host and are verified again',
    'Both databases have one from the last day off the host, and a recent one that was verified.',
  ],
  files_not_copied: [
    'Not every stored file of Witness has a copy off its host',
    'Witness still answers. A recording or document may be gone from the file store already, would be',
    'lost with it, or was not read again in the time agreed. Look at what scripts/pilot/backup.sh said when it last ran.',
  ],
  files_copied: [
    'Every stored file of Witness has a copy off its host again',
    'Each was seen in the file store in the last day, and has an encrypted copy elsewhere.',
  ],
  recovery_unfinished: [
    'A recovery of Witness is not finished: its stored files were not compared yet',
    'Its database was recovered. Until scripts/ops/recover-files.sh has read every file, nobody',
    'knows which are missing, and none is shown as verified.',
  ],
  recovery_incomplete: [
    'Stored files of Witness are missing, or are not what was stored',
    'Witness still answers. Those files are not served, and people see that they are not there.',
    'The recovery of the files is not complete until scripts/ops/recover-files.sh says that it is.',
  ],
  recovery_finished: [
    'Every stored file of Witness is whole again',
    'Each was read to its end and is what was stored, or its record is gone.',
  ],
  identity_held: [
    'The identity provider of Witness still refuses changes',
    'People can sign in. Nobody can register, choose a new password or be disabled there until a',
    'backup from after its enrolment was verified. See docs/operations/IDENTITY_PROVIDER_RECOVERY.md,',
    '"The hold".',
  ],
  identity_free: [
    'The identity provider of Witness accepts changes again',
    'It is enrolled, and backups from after that were verified.',
  ],
  open: ['Witness is open again', 'Its database is vouched for, and the archive has everything.'],
};

@Injectable()
export class MailerService {
  private readonly logger = new Logger(MailerService.name);

  constructor(@Inject(WITNESS_CONFIG) private readonly config: WitnessConfig) {}

  async sendInvitation(mail: InvitationMail): Promise<{ readonly messageId: string | null }> {
    return this.send({
      to: mail.to,
      subject: `You have been invited to Witness — ${mail.organisationName}`,
      text: [
        'You have been invited to Witness.',
        '',
        `Organisation: ${mail.organisationName}`,
        `Invited email: ${mail.invitedEmail}`,
        `Role: ${mail.role}`,
        '',
        'Activate your account:',
        mail.activationUrl,
        '',
        `Use exactly ${mail.invitedEmail} when authenticating. Witness securely matches the ` +
          'verified identity email to the existing invitation; the invitation email itself is not authorization.',
        '',
        'Need help? Contact support@buildwithwitness.com',
      ].join('\n'),
    });
  }

  /**
   * A genuinely different invitation from `sendInvitation` above: this one
   * carries a bearer link (the token identifies which invitation; the
   * accept endpoint still independently requires the signed-in principal's
   * verified email to match — see `workspace-invitation.ts`'s file header
   * and ADR-0028). Same SMTP transport and "no credential in the message"
   * discipline as the organisation-invitation email; distinct content
   * because what it grants and how it is redeemed are both different.
   */
  async sendWorkspaceInvitation(
    mail: WorkspaceInvitationMail,
  ): Promise<{ readonly messageId: string | null }> {
    return this.send({
      to: mail.to,
      subject: `${mail.organisationName} has invited you to ${mail.workspaceName}`,
      text: [
        `${mail.organisationName} has invited you to participate in ${mail.workspaceName} on Witness.`,
        '',
        `Invited by: ${mail.inviterDisplayName}`,
        `Role: ${mail.role}`,
        ...(mail.message !== null ? ['', mail.message] : []),
        '',
        'View and respond to this invitation:',
        mail.invitationUrl,
        '',
        `This invitation expires ${mail.expiresAt.toISOString()}.`,
        '',
        'Need help? Contact support@buildwithwitness.com',
      ].join('\n'),
    });
  }

  /**
   * Said to every address on an account when its sign-ins or its address for
   * mail change, and once to one just removed. A former employer may read it,
   * so it is the same each time and names no person, address or workspace.
   */
  async sendSecurityNotice(to: string): Promise<{ readonly messageId: string | null }> {
    return this.send({
      to,
      subject: 'A change to a Witness account',
      text: [
        'The sign-ins or email settings of a Witness account that uses, or used, this address',
        'have changed.',
        '',
        'If you made the change, you do not need to do anything.',
        '',
        'If you did not, sign in to Witness and look at "How I sign in" under My profile. If you',
        'cannot sign in, contact support@buildwithwitness.com',
        '',
        'To protect the account, this message does not say more.',
      ].join('\n'),
    });
  }

  /** To whoever runs this installation. It names the installation and nothing in it. */
  async sendOperatorAlert(
    to: string,
    { environment, state }: { readonly environment: string; readonly state: OperatorAlert },
  ): Promise<{ readonly messageId: string | null }> {
    const [subject, ...text] = OPERATOR_ALERTS[state];
    return this.send({
      to,
      subject: `[${environment}] ${subject}`,
      text: [
        ...text,
        '',
        state.startsWith('backups_')
          ? 'See docs/operations/BACKUP_LIFECYCLE.md, "When it fails".'
          : state.startsWith('recovery_')
            ? 'See docs/operations/STORED_FILE_RECOVERY.md, "When a recovery is finished".'
            : 'See docs/operations/DATABASE_RELEASE_GATES.md, "When it closes".',
      ].join('\n'),
    });
  }

  /** The only way out. It logs that something was sent, never to whom. */
  private async send(mail: {
    readonly to: string;
    readonly subject: string;
    readonly text: string;
  }): Promise<{ readonly messageId: string | null }> {
    const smtp = this.config.smtp;
    if (smtp.from === '' || smtp.user === '' || smtp.password === '') {
      throw new Error('SMTP is not configured.');
    }

    const transport = nodemailer.createTransport({
      host: smtp.host,
      port: smtp.port,
      secure: smtp.ssl,
      requireTLS: smtp.starttls,
      auth: { user: smtp.user, pass: smtp.password },
    });

    try {
      const info = await transport.sendMail({
        from: { address: smtp.from, name: smtp.fromDisplayName || 'Witness' },
        replyTo: smtp.replyTo || undefined,
        ...mail,
      });
      this.logger.log('A message was accepted by SMTP.');
      return { messageId: typeof info.messageId === 'string' ? info.messageId : null };
    } finally {
      transport.close();
    }
  }
}
