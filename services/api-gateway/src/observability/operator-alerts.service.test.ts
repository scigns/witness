import { describe, expect, it, vi } from 'vitest';

import type { AccessGate } from '../infrastructure/access-gate.js';
import type { IdentityProviderGate } from '../identity-provider/identity-provider-gate.js';
import type { PrismaService } from '../infrastructure/prisma.service.js';
import type { MailerService } from '../infrastructure/mailer.js';
import type { SecurityJournalService } from '../security-journal/security-journal.service.js';
import { OperatorAlertsService } from './operator-alerts.service.js';

const MINUTE = 60_000;

function setUp(
  operatorAlertEmail: string | null = 'operator@example.org',
  objectStorageEnabled = false,
) {
  const service = {
    open: true,
    unreachableSince: null as Date | null,
    closedSince: null as Date | null,
    sealedAt: new Date(0),
    /** Of each database, the last that left the host. */
    left: { witness: new Date(8.64e15), keycloak: new Date(8.64e15) },
    allCopiedAt: null as Date | null,
    /** And the last that somebody outside production verified. */
    verified: { witness: new Date(8.64e15), keycloak: new Date(8.64e15) },
  };
  const prisma = {
    databaseSeal: { findUnique: async () => ({ sealedAt: service.sealedAt }) },
    fileCopyState: {
      findUnique: async () =>
        service.allCopiedAt === null ? null : { allCopiedAt: service.allCopiedAt },
    },
    storedBackup: {
      findMany: async ({ where }: { where: { takenAt: { gt: Date }; verifiedAt?: object } }) =>
        Object.values(where.verifiedAt === undefined ? service.left : service.verified).filter(
          (at) => at > where.takenAt.gt,
        ),
    },
  };
  const sendOperatorAlert = vi.fn().mockResolvedValue({ messageId: null });
  const alerts = new OperatorAlertsService(
    { isOpen: async () => service.open } as unknown as AccessGate,
    service as unknown as SecurityJournalService,
    { sendOperatorAlert } as unknown as MailerService,
    service as unknown as IdentityProviderGate,
    prisma as unknown as PrismaService,
    {
      ...{ objectStorageEnabled, operatorAlertEmail },
      securityArchive: { environment: 'pilot' },
    } as never,
  );
  const told = () => sendOperatorAlert.mock.calls.map(([, { state }]) => state as string);
  return { service, alerts, sendOperatorAlert, told };
}

describe('operator alerts', () => {
  it('say when the archive is out of reach, when Witness closes, and when it opens', async () => {
    const { service, alerts, told } = setUp();
    await alerts.look(0);
    service.unreachableSince = new Date(0);
    await alerts.look(MINUTE / 2);
    expect(told()).toEqual([]);
    await alerts.look(MINUTE);
    await alerts.look(2 * MINUTE);
    service.open = false;
    await alerts.look(15 * MINUTE);
    service.open = true;
    service.unreachableSince = null;
    await alerts.look(20 * MINUTE);
    await alerts.look(600 * MINUTE);
    expect(told()).toEqual(['archive_unreachable', 'closed', 'open']);
  });

  it('say when nobody can sign in because of the identity provider', async () => {
    const { service, alerts, told } = setUp();
    service.closedSince = new Date(0);
    await alerts.look(MINUTE / 2);
    expect(told()).toEqual([]);
    await alerts.look(MINUTE);
    service.closedSince = null;
    await alerts.look(2 * MINUTE);
    expect(told()).toEqual(['sign_in_closed', 'open']);
  });

  it('say when a database has had no backup off the host for a day, and when it has again', async () => {
    const { service, alerts, told } = setUp();
    const HOUR = 60 * MINUTE;
    service.sealedAt = new Date(10 * HOUR);
    service.left.keycloak = new Date(0);
    await alerts.look(30 * HOUR);
    expect(told()).toEqual([]);
    await alerts.look(37 * HOUR);
    await alerts.look(38 * HOUR);
    expect(told()).toEqual(['backups_overdue']);
    // Whether people are served is another matter, and is said as well.
    service.open = false;
    await alerts.look(39 * HOUR);
    expect(told()).toEqual(['backups_overdue', 'closed']);
    service.open = true;
    service.left.keycloak = new Date(39 * HOUR);
    await alerts.look(40 * HOUR);
    expect(told()).toEqual(['backups_overdue', 'closed', 'open', 'backups_current']);
  });

  it('say when not every file in the file store was seen to have a copy for a day', async () => {
    const { service, alerts, told } = setUp(undefined, true);
    const HOUR = 60 * MINUTE;
    await alerts.look(20 * HOUR);
    expect(told()).toEqual([]);
    await alerts.look(27 * HOUR);
    service.allCopiedAt = new Date(27 * HOUR);
    await alerts.look(28 * HOUR);
    await alerts.look(54 * HOUR);
    expect(told()).toEqual(['files_not_copied', 'files_copied', 'files_not_copied']);
  });

  it('say when backups leave the host and nobody has verified one for two days', async () => {
    const { service, alerts, told } = setUp();
    const HOUR = 60 * MINUTE;
    service.verified.witness = new Date(0);
    await alerts.look(51 * HOUR);
    expect(told()).toEqual([]);
    await alerts.look(53 * HOUR);
    expect(told()).toEqual(['backups_unverified']);
    // None at all is worse, and is what is said then.
    service.left.witness = new Date(0);
    await alerts.look(54 * HOUR);
    service.left.witness = new Date(54 * HOUR);
    service.verified.witness = new Date(30 * HOUR);
    await alerts.look(55 * HOUR);
    expect(told()).toEqual(['backups_unverified', 'backups_overdue', 'backups_current']);
  });

  it('are repeated while it lasts, and until they can be sent', async () => {
    const { service, alerts, sendOperatorAlert, told } = setUp();
    service.open = false;
    sendOperatorAlert.mockRejectedValueOnce(new Error('no route'));
    await alerts.look(0);
    await alerts.look(MINUTE);
    await alerts.look(2 * MINUTE);
    expect(told()).toEqual(['closed', 'closed']);
    await alerts.look(5 * 60 * MINUTE);
    expect(told()).toHaveLength(3);
  });

  it('go to nobody in development', async () => {
    const { service, alerts, told } = setUp(null);
    service.open = false;
    await alerts.look(0);
    expect(told()).toEqual([]);
  });
});
