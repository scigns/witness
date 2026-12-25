import { Prisma } from '@prisma/client';
import { describe, expect, it } from 'vitest';

import { IN_A_SESSION } from './erasure.service.js';

describe('erasing a session', () => {
  it('decides about every model that belongs to one, so a new one cannot be left behind', () => {
    const inSession = Prisma.dmmf.datamodel.models
      .filter(({ fields }) => fields.some(({ name }) => name === 'sessionId'))
      .map(({ name }) => name);
    expect(Object.keys(IN_A_SESSION).sort()).toEqual(inSession.sort());
  });
});
