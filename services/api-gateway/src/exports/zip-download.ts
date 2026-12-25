/**
 * A ZIP archive written straight to a response, one entry at a time, so that a
 * workspace full of recordings is never held in memory at once. Entries are
 * stored uncompressed: most of the bulk is audio and images, which are
 * compressed already.
 */

import { createHash } from 'node:crypto';
import { once } from 'node:events';
import type { Writable } from 'node:stream';

import type { Response } from 'express';

import { Zip, ZipPassThrough } from 'fflate';

import { downloadDisposition } from '../storage/upload-metadata.js';

/** A private copy: saved rather than opened, and never kept by a cache on the way. */
export function startDownload(response: Response, name: string): Response {
  return response.set({
    'Content-Type': 'application/zip',
    'Content-Disposition': downloadDisposition(
      `${name}-${new Date().toISOString().slice(0, 10)}.zip`,
    ),
    'Cache-Control': 'private, no-store',
    'X-Content-Type-Options': 'nosniff',
  });
}

export interface ZipEntry {
  readonly path: string;
  readonly bytes: number;
  readonly sha256: string;
}

export class ZipDownload {
  readonly entries: ZipEntry[] = [];
  private readonly zip: Zip;

  constructor(private readonly out: Writable) {
    this.zip = new Zip((error, chunk) => {
      if (error !== null) throw error;
      if (!out.destroyed) out.write(chunk);
    });
  }

  async add(path: string, content: Buffer): Promise<void> {
    const entry = new ZipPassThrough(path);
    this.zip.add(entry);
    entry.push(content, true);
    this.entries.push({
      path,
      bytes: content.length,
      sha256: createHash('sha256').update(content).digest('hex'),
    });
    // Wait for a slow reader, and stop for one that has gone.
    if (this.out.writableNeedDrain && !this.out.destroyed) {
      const waiting = new AbortController();
      await Promise.race([
        once(this.out, 'drain', { signal: waiting.signal }),
        once(this.out, 'close', { signal: waiting.signal }),
      ]).finally(() => waiting.abort());
    }
    if (this.out.destroyed) throw new Error('The download was closed before it finished.');
  }

  async json(path: string, value: unknown): Promise<void> {
    await this.add(path, Buffer.from(`${JSON.stringify(value, null, 2)}\n`, 'utf8'));
  }

  end(): void {
    this.zip.end();
    this.out.end();
  }
}
