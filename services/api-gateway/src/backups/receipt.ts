/**
 * What somebody outside production signs once they have read a backup to its
 * end: that this one, in this bucket, was there once, whole, encrypted, and
 * locked until then. It is kept beside the backups, where production can read it
 * and cannot write.
 *
 * Without one, a backup is only uploaded. That the store took it, or says that
 * it has something of that name already, is nobody's word that it can be used.
 */

import { z } from 'zod';

import type { BackupPeriod } from '@witness/config';

import { openSigned, signed } from '../security-journal/segment.js';

const receiptSchema = z
  .object({
    version: z.literal(1),
    environment: z.string(),
    period: z.string(),
    name: z.string(),
    sha256: z.string().regex(/^[\da-f]{64}$/u),
    bytes: z.number().int().positive(),
    /** Which one of that name, by the store's own mark. */
    versionId: z.string().nullable(),
    /** Until when nobody at all could remove it. */
    lockedUntil: z.string().datetime(),
    verifiedAt: z.string().datetime(),
  })
  .strict();
export type Receipt = z.infer<typeof receiptSchema>;

export const signReceipt = (receipt: Receipt, signingKey: string) => signed(receipt, signingKey);

/** Null unless it is genuine and about exactly this one. */
export function openReceipt(
  text: string,
  expected: {
    readonly environment: string;
    readonly period: BackupPeriod;
    readonly name: string;
    readonly sha256: string;
  },
  trustedKeys: readonly string[],
): Receipt | null {
  let receipt: Receipt;
  try {
    receipt = receiptSchema.parse(openSigned(text, trustedKeys));
  } catch {
    return null;
  }
  const { environment, period, name, sha256 } = expected;
  const same =
    receipt.environment === environment &&
    receipt.period === period &&
    receipt.name === name &&
    receipt.sha256 === sha256;
  return same ? receipt : null;
}
