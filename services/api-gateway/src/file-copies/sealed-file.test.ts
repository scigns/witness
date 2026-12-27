import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { readPrivateKeys } from './recover-files.js';
import { open, readCertificate, seal, sha256Of, unwrap } from './sealed-file.js';

const folder = mkdtempSync(join(tmpdir(), 'witness-sealed-'));
function pair(name: string, ...algorithm: string[]) {
  const [key, certificate] = [join(folder, `${name}.key`), join(folder, `${name}.crt`)];
  execFileSync(
    'openssl',
    [
      ...['req', '-x509', '-newkey', ...algorithm, '-nodes', '-days', '2', '-subj', '/CN=backup'],
      ...['-keyout', key, '-out', certificate],
    ],
    { stdio: 'ignore' },
  );
  return { certificate, pem: readFileSync(certificate, 'utf8'), key: readFileSync(key, 'utf8') };
}

let one: ReturnType<typeof pair>;
let other: ReturnType<typeof pair>;
beforeAll(() => {
  one = pair('one', 'rsa:3072');
  other = pair('other', 'rsa:3072');
}, 60_000);
afterAll(() => rmSync(folder, { recursive: true, force: true }));

const CONTENT = Buffer.from('What somebody said in a recording');

describe('a sealed file', () => {
  it('is opened only by the private key it was made for', () => {
    const certificate = readCertificate(one.pem);
    const sealed = seal(CONTENT, certificate);
    expect(sealed.sha256).toBe(sha256Of(sealed.content));
    expect(sealed.content.includes(CONTENT)).toBe(false);
    const [mine] = readPrivateKeys(one.key);
    const [theirs] = readPrivateKeys(other.key);
    expect(unwrap(sealed.wrappedKey, theirs!)).toBeNull();
    expect(open(sealed.content, unwrap(sealed.wrappedKey, mine!)!)).toEqual(CONTENT);
    // Two of the same file cannot be told to be the same.
    expect(seal(CONTENT, certificate).sha256).not.toBe(sealed.sha256);
  });

  it('does not open if a single byte of it is another', () => {
    const { content, wrappedKey } = seal(CONTENT, readCertificate(one.pem));
    const key = unwrap(wrappedKey, readPrivateKeys(one.key)[0]!)!;
    for (let at = 0; at < content.length; at += 1) {
      const altered = Buffer.from(content);
      altered[at]! ^= 1;
      expect(open(altered, key)).toBeNull();
    }
    expect(open(content.subarray(0, 20), key)).toBeNull();
  });

  it('knows its certificate by the fingerprint that openssl says', () => {
    const said = execFileSync('openssl', [
      ...['x509', '-in', one.certificate, '-noout', '-fingerprint', '-sha256'],
    ]).toString();
    const fingerprint = said.split('=')[1]!.trim().replaceAll(':', '').toLowerCase();
    expect(readCertificate(one.pem).sha256).toBe(fingerprint);
  });

  it('is made for no certificate that has ended, is weak, or is of another kind', () => {
    const later = new Date(Date.now() + 5 * 24 * 60 * 60_000);
    expect(() => readCertificate(one.pem, later)).toThrow(/not valid now/u);
    expect(() => readCertificate('x')).toThrow(/not a certificate/u);
    expect(() => readCertificate(pair('weak', 'rsa:2048').pem)).toThrow(/3072/u);
    expect(() =>
      readCertificate(pair('curve', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256').pem),
    ).toThrow(/RSA/u);
  });

  it('reads several private keys, and none that is not one', () => {
    expect(readPrivateKeys(`${one.key}\n${other.key}`)).toHaveLength(2);
    expect(() => readPrivateKeys(one.pem)).toThrow(/not a private key/u);
    expect(() => readPrivateKeys('')).toThrow(/not a private key/u);
  });
});
