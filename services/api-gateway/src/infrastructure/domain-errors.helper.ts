/** Answer a broken domain rule as a client error with its own code, not as a server fault. */

import { BadRequestException } from '@nestjs/common';
import { DomainError } from '@witness/domain';

export async function translateDomainErrors<T>(operation: () => Promise<T>): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    if (!(error instanceof DomainError)) throw error;
    throw new BadRequestException({ error: { code: error.code, message: error.message } });
  }
}
