import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import type pg from 'pg';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { digestOf, MIGRATIONS_DIGEST, whyNot } from './access.js';
import { loadConfig } from './config.js';

const directory = fileURLToPath(
  new URL('../../../services/api-gateway/prisma/migrations', import.meta.url),
);
const shipped = readdirSync(directory)
  .map((name) => ({ name, file: join(directory, name, 'migration.sql') }))
  .filter(({ file }) => existsSync(file))
  .map(({ name, file }) => ({
    name,
    checksum: createHash('sha256').update(readFileSync(file)).digest('hex'),
    finished: true,
  }));

const answering = (migrations: readonly object[], problem: string | null) =>
  ({
    query: async (sql: string) =>
      sql.includes('_prisma_migrations') ? { rows: migrations } : { rows: [{ problem }] },
  }) as unknown as pg.Pool;
const deployed = { deployed: true, environment: 'production', maxLagMinutes: 15 };

describe('what the worker may work on', () => {
  it('knows the migrations of this release', () => {
    expect(digestOf(shipped)).toBe(MIGRATIONS_DIGEST);
  });

  it('is the database of this release, and the current one', async () => {
    expect(await whyNot(answering(shipped, null), deployed)).toBeNull();
    expect(await whyNot(answering(shipped, 'superseded'), deployed)).toBe('superseded');
    expect(await whyNot(answering(shipped.slice(1), null), deployed)).toContain('another release');
    const later = [...shipped, { name: '2999_later', checksum: 'x', finished: true }];
    expect(await whyNot(answering(later, null), deployed)).toContain('another release');
    const [first, ...rest] = shipped;
    const broken = [{ ...first, finished: false }, ...rest];
    expect(await whyNot(answering(broken, null), deployed)).toContain('did not finish');
  });

  describe('its settings', () => {
    afterEach(() => vi.unstubAllEnvs());
    const connect = () => {
      for (const name of ['DATABASE_URL', 'NEO4J_URI', 'NEO4J_USER', 'NEO4J_PASSWORD']) {
        vi.stubEnv(name, 'x');
      }
    };

    it('leave nothing out by being left out', () => {
      connect();
      vi.stubEnv('WITNESS_DEPLOYMENT_PROFILE', '');
      vi.stubEnv('WITNESS_ENVIRONMENT_ID', '');
      expect(() => loadConfig()).toThrow('WITNESS_ENVIRONMENT_ID');
      vi.stubEnv('WITNESS_ENVIRONMENT_ID', 'production');
      expect(loadConfig().access).toEqual(deployed);
      vi.stubEnv('WITNESS_SECURITY_ARCHIVE_MAX_LAG_MINUTES', 'never');
      expect(() => loadConfig()).toThrow('MAX_LAG');
    });

    it('spare a developer the archive', () => {
      connect();
      vi.stubEnv('WITNESS_DEPLOYMENT_PROFILE', 'development');
      expect(loadConfig().access.deployed).toBe(false);
    });
  });
});
