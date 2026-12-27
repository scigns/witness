/**
 * An archive in a folder, for tests and rehearsals. It protects nothing from
 * whoever can write there, so configuration refuses it for a real environment,
 * and what it says of its protection is only so that the rest can be tried out.
 * A checkpoint names its environment, so one made here is good for no other.
 */

import { randomUUID } from 'node:crypto';
import { link, mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import type { ArchivedItem, ArchiveReader, ArchiveWriter } from './archive.port.js';

const failedWith = (error: unknown, code: string) =>
  error instanceof Error && 'code' in error && error.code === code;

export class DirectoryArchive implements ArchiveWriter, ArchiveReader {
  constructor(private readonly root: string) {}

  async create(name: string, content: string): Promise<'created' | 'exists'> {
    const file = join(this.root, name);
    await mkdir(dirname(file), { recursive: true });
    // Whole or not at all, and never over another.
    const partial = `${file}.${randomUUID()}.partial`;
    try {
      await writeFile(partial, content, { flag: 'wx', mode: 0o600 });
      await link(partial, file);
      return 'created';
    } catch (error) {
      if (failedWith(error, 'EEXIST')) return 'exists';
      throw error;
    } finally {
      await rm(partial, { force: true });
    }
  }

  async read(name: string): Promise<string | null> {
    try {
      return await readFile(join(this.root, name), 'utf8');
    } catch (error) {
      if (failedWith(error, 'ENOENT')) return null;
      throw error;
    }
  }

  async readLocked(name: string): Promise<{ content: string; lockedUntil: Date } | null> {
    const content = await this.read(name);
    return content === null ? null : { content, lockedUntil: new Date(8.64e15) };
  }

  async list(prefix: string): Promise<ArchivedItem[]> {
    try {
      const names = await readdir(join(this.root, prefix));
      return await Promise.all(
        names
          .filter((name) => !name.endsWith('.partial'))
          .sort()
          .map(async (name) => {
            const { mtime } = await stat(join(this.root, prefix, name));
            return { name: `${prefix}${name}`, versions: 1, storedAt: mtime };
          }),
      );
    } catch (error) {
      if (failedWith(error, 'ENOENT')) return [];
      throw error;
    }
  }

  async shortcomings(): Promise<string[]> {
    return [];
  }
}
