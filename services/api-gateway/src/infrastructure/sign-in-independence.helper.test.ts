import { describe, expect, it } from 'vitest';

import { areIndependent, whereaboutsOf } from './sign-in-independence.helper.js';

describe('whether two addresses are independent', () => {
  it.each([
    ['one mailbox, written differently', 'ana@gmail.com', 'A.na+work@googlemail.com'],
    ['one mailbox with a tag', 'ana@agency.example', 'ana+private@agency.example'],
    ['colleagues at one organisation', 'ana@agency.example', 'home@agency.example'],
    ['a part of one organisation', 'ana@agency.gov.au', 'ana@mail.agency.gov.au'],
    ['one written with a final dot', 'ana@agency.example', 'home@agency.example.'],
  ])('not for %s', (_, one, other) => {
    expect(areIndependent(one, other)).toBe(false);
    expect(areIndependent(other, one)).toBe(false);
  });

  it.each([
    ['two people at a public provider', 'ana@gmail.com', 'ben@gmail.com'],
    ['an organisation and a public provider', 'ana@agency.example', 'ana@gmail.com'],
    ['two organisations', 'ana@agency.gov.au', 'ana@council.gov.au'],
    ['two organisations with one last label', 'ana@agency.example', 'ana@other.example'],
    ['a dot that matters, away from Gmail', 'a.na@outlook.com', 'ana@outlook.com'],
  ])('for %s', (_, one, other) => {
    expect(areIndependent(one, other)).toBe(true);
  });

  it('names nobody as running a public provider', () => {
    expect(whereaboutsOf('Ana@Gmail.com')).toEqual({ mailbox: 'ana@gmail.com', domain: null });
  });
});
