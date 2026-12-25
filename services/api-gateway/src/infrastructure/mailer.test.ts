import { Logger } from '@nestjs/common';
import nodemailer from 'nodemailer';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { WitnessConfig } from '@witness/config';

import { MailerService } from './mailer.js';

const config = {
  smtp: { from: 'hello@witness.example', user: 'u', password: 'p', host: 'h', port: 587 },
} as unknown as WitnessConfig;

describe('mail', () => {
  afterEach(() => vi.restoreAllMocks());

  it('says the same to every address about a change, and logs no address', async () => {
    const sendMail = vi.fn().mockResolvedValue({ messageId: 'm' });
    vi.spyOn(nodemailer, 'createTransport').mockReturnValue({
      sendMail,
      close: vi.fn(),
    } as never);
    const log = vi.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    const mailer = new MailerService(config);

    await mailer.sendSecurityNotice('former@employer.example');
    await mailer.sendSecurityNotice('ana@home.example');
    const [former, own] = sendMail.mock.calls.map(([mail]) => mail as Record<string, string>);
    expect([former!.to, own!.to]).toEqual(['former@employer.example', 'ana@home.example']);
    expect({ ...former, to: '' }).toEqual({ ...own, to: '' });
    // Whoever reads the former mailbox learns no address, name or place from it.
    const said = `${former!.subject} ${former!.text}`.replaceAll(
      'support@buildwithwitness.com',
      '',
    );
    expect(said).not.toMatch(/@|https?:/u);

    await mailer.sendInvitation({
      to: 'ana@home.example',
      organisationName: 'Host',
      invitedEmail: 'ana@home.example',
      role: 'reader',
      activationUrl: 'http://localhost/activate',
    });
    expect(JSON.stringify(log.mock.calls)).not.toContain('@');
  });
});
