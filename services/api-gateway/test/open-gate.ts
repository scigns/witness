import type { AccessGate } from '../src/infrastructure/access-gate.js';

/** For tests of what a service does once its database may be served. */
export const openGate = {
  problems: async () => [],
  isOpen: async () => true,
  requireOpen: async () => undefined,
} as unknown as AccessGate;
