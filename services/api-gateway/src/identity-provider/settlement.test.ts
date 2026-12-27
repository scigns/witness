import { describe, expect, it } from 'vitest';

import { destinationHash } from '../infrastructure/addresses.helper.js';
import { reasonToClose, settleFactors } from './reconcile.js';
import { isCurrent } from './settlement.js';

describe('which copy of the identity provider this is', () => {
  const last = { binding: 'one', mark: 10n, segment: 7n };
  const there = { sealed: true, unbroken: true, ...last };

  it('is the current one only while everything about it says so', () => {
    expect(isCurrent(there, last)).toBe(true);
    // Witness's own database was recovered from a backup, so it is behind.
    expect(isCurrent({ ...there, mark: 500n }, last)).toBe(true);
    // The archive may have got one more after the last mark.
    expect(isCurrent({ ...there, segment: 6n }, last)).toBe(true);
  });

  it.each([
    ['a dump that was restored', { sealed: false }],
    ['files that were put back since', { unbroken: false }],
    ['one from before the last recovery', { binding: 'another' }],
    ['an earlier state', { mark: 9n }],
    ['one that was no longer in use at the end', { segment: 5n }],
  ])('is not %s', (_, other) => {
    expect(isCurrent({ ...there, ...other }, last)).toBe(false);
  });

  it('is never the current one where Witness knows of none', () => {
    expect(isCurrent(there, { ...last, binding: null })).toBe(false);
  });
});

describe('which identities a restored copy may not open any more', () => {
  const ana = { id: 'ana', email: 'Ana@example.org', enabled: true };
  const link = { email: 'ana@example.org' };
  const known = {
    enabled: true,
    removed: false,
    addressHash: destinationHash('ana', 'ana@example.org'),
    secondFactors: [],
    secondFactorRequired: false,
    unsettled: false,
  };
  const none = new Set<string>();

  it('keeps one that everybody agrees on, also if it never signed in to Witness', () => {
    expect(reasonToClose(ana, link, known, none)).toBeNull();
    expect(reasonToClose(ana, undefined, known, none)).toBeNull();
  });

  it('closes one that Witness never heard of, as nothing can be said of it', () => {
    expect(reasonToClose(ana, undefined, undefined, none)).toBe('unheard');
  });

  it('closes what was removed, disabled or deleted, whatever else is said of it', () => {
    expect(reasonToClose(ana, link, known, new Set(['ana']))).toBe('retired');
    expect(reasonToClose(ana, link, { ...known, enabled: false }, none)).toBe('revoked');
    expect(reasonToClose(ana, link, { ...known, removed: true }, none)).toBe('revoked');
  });

  it('closes one whose address is not the last that was known', () => {
    const moved = { ...known, addressHash: destinationHash('ana', 'ana@new.example') };
    expect(reasonToClose(ana, undefined, moved, none)).toBe('address');
    expect(reasonToClose(ana, { email: 'ana@new.example' }, known, none)).toBe('address');
    expect(reasonToClose(ana, { email: null }, known, none)).toBe('address');
    expect(reasonToClose({ ...ana, email: null }, link, known, none)).toBe('address');
  });
});

describe('which second factors of a restored copy still count', () => {
  const app = { id: 'one', type: 'otp', name: 'otp:aa' };
  const other = { id: 'two', type: 'otp', name: 'otp:bb' };
  const key = { id: 'three', type: 'webauthn', name: 'webauthn:cc' };

  it.each([
    ['the same', [app], ['otp:aa'], [], false],
    ['none, then or now', [], [], [], false],
    ['one that was taken away since', [app], [], ['one'], false],
    ['one of two taken away since', [app, other], ['otp:bb'], ['one'], false],
    ['one more set up since', [app], ['otp:aa', 'otp:bb'], [], false],
    ['the first set up since', [], ['otp:aa'], [], true],
    ['replaced since', [app], ['otp:bb'], ['one'], true],
    ['a security key left, but not the app', [key], ['otp:aa', 'webauthn:cc'], [], true],
  ])('%s', (_, there, secondFactors, revoked, lost) => {
    expect(settleFactors(there, { secondFactors })).toEqual({ revoked, lost });
  });
});
