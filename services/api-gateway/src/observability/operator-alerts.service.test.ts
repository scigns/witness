import { describe, expect, it, vi } from 'vitest';

import type { AccessGate } from '../infrastructure/access-gate.js';
import type { IdentityProviderGate } from '../identity-provider/identity-provider-gate.js';
import type { MailerService } from '../infrastructure/mailer.js';
import type { SecurityJournalService } from '../security-journal/security-journal.service.js';
import { OperatorAlertsService } from './operator-alerts.service.js';

const MINUTE = 60_000;

function setUp(operatorAlertEmail: string | null = 'operator@example.org') {
  const service = {
    open: true,
    unreachableSince: null as Date | null,
    closedSince: null as Date | null,
  };
  const sendOperatorAlert = vi.fn().mockResolvedValue({ messageId: null });
  const alerts = new OperatorAlertsService(
    { isOpen: async () => service.open } as unknown as AccessGate,
    service as unknown as SecurityJournalService,
    { sendOperatorAlert } as unknown as MailerService,
    service as unknown as IdentityProviderGate,
    { operatorAlertEmail, securityArchive: { environment: 'pilot' } } as never,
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
