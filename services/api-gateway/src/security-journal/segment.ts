/**
 * What goes to the archive: a signed, numbered part of the journal.
 *
 * Each names its environment, follows the one before by its hash, and says how
 * far the journal had got. So an altered, foreign, missing or half-sent one
 * shows, and so does a journal that went on after the last one that arrived.
 * One without entries says that nothing has happened, which matters as much.
 */

import { createPrivateKey, createPublicKey, sign, verify, type KeyObject } from 'node:crypto';
import { z } from 'zod';

import { sha256 } from '../infrastructure/hashing.js';

export const NO_HASH = '0'.repeat(64);

const hash = z.string().regex(/^[\da-f]{64}$/u);
const count = z.number().int().nonnegative();
const entrySchema = z.object({ sequence: count, hash, body: z.string() }).strict();
const segmentSchema = z
  .object({
    version: z.literal(1),
    environment: z.string(),
    /** Another one after each recovery. */
    incarnation: z.string().uuid(),
    number: count.min(1),
    previous: hash,
    at: z.string().datetime(),
    /** How long the service that sent this goes on answering without sending another. */
    maxLagMinutes: count.min(1),
    /** The last entry there was, whether or not it is in here. */
    head: z.object({ sequence: count, hash }).strict(),
    entries: z.array(entrySchema),
  })
  .strict();
const envelopeSchema = z.object({ payload: z.string(), signature: z.string() }).strict();

export type JournalEntry = z.infer<typeof entrySchema>;
export type Segment = z.infer<typeof segmentSchema>;

/** Its message says which one and why, and quotes nothing from it. */
export class EvidenceRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'EvidenceRefusedError';
  }
}

export const folderOf = (environment: string) => `${environment}/`;
export const nameOf = (environment: string, number: number) =>
  `${folderOf(environment)}${String(number).padStart(12, '0')}.json`;

export const hashOfEntry = (sequence: number, previous: string, body: string) =>
  sha256(`${sequence} ${previous} ${body}`);
export const hashOfSegment = (text: string) =>
  sha256(envelopeSchema.parse(JSON.parse(text)).payload);

export const signSegment = (segment: Segment, signingKey: string) => signed(segment, signingKey);

/** An envelope around exactly the text that was signed. */
export function signed(content: object, signingKey: string): string {
  const key = createPrivateKey({
    key: Buffer.from(signingKey, 'base64'),
    format: 'der',
    type: 'pkcs8',
  });
  const payload = JSON.stringify(content);
  const signature = sign(null, Buffer.from(payload), key).toString('base64');
  return JSON.stringify({ payload, signature });
}

function trusted(keys: readonly string[]): KeyObject[] {
  return keys.map((key) =>
    createPublicKey({ key: Buffer.from(key, 'base64'), format: 'der', type: 'spki' }),
  );
}

/** What is in it, if one of these keys signed it. Throws otherwise, saying nothing of use. */
export function openSigned(text: string, trustedKeys: readonly string[]): unknown {
  const { payload, signature } = envelopeSchema.parse(JSON.parse(text));
  const genuine = trusted(trustedKeys).some((key) =>
    verify(null, Buffer.from(payload), key, Buffer.from(signature, 'base64')),
  );
  if (!genuine) throw new Error('unsigned');
  return JSON.parse(payload);
}

/** Throws unless it is whole, signed by a trusted key, and the one that was asked for. */
export function openSegment(
  text: string,
  expected: { readonly environment: string; readonly number: number },
  trustedKeys: readonly string[],
): Segment {
  const which = `Segment ${expected.number} of the archive`;
  let segment: Segment;
  try {
    segment = segmentSchema.parse(openSigned(text, trustedKeys));
  } catch {
    throw new EvidenceRefusedError(`${which} is damaged, or is not signed by a trusted key.`);
  }
  if (segment.environment !== expected.environment) {
    throw new EvidenceRefusedError(`${which} is from another environment.`);
  }
  if (segment.number !== expected.number) {
    throw new EvidenceRefusedError(`${which} has another segment’s name.`);
  }
  return segment;
}
