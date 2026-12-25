import { Logger } from '@nestjs/common';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { StructuredLogger } from '../observability/structured-logger.js';

const PRIVATE = 'PRIVATE-MARKER';

/** Real subprocesses standing in for the real programs, so that Node writes the errors. */
describe('LocalWhisperAdapter failures', () => {
  const bin = mkdtempSync(join(tmpdir(), 'witness-whisper-test-'));
  const path = process.env['PATH'];
  const lines: string[] = [];

  const program = (name: string, script: string) => {
    writeFileSync(join(bin, name), `#!/bin/sh\n${script}\n`);
    chmodSync(join(bin, name), 0o755);
  };
  const quoting = `printf 'title : ${PRIVATE}\\n    at ${PRIVATE} (x.js:1:1)\\n' >&2; echo ${PRIVATE}`;
  const transcribe = async () => {
    const { LocalWhisperAdapter } = await import('./local-whisper.adapter.js');
    return new LocalWhisperAdapter().transcribe(Buffer.from(PRIVATE), 'audio/webm').then(
      () => 'succeeded',
      (error: unknown) => (error as Error).message,
    );
  };

  beforeEach(() => {
    lines.length = 0;
    vi.resetModules();
    process.env['PATH'] = `${bin}:${path}`;
    process.env['WITNESS_WHISPER_BIN'] = join(bin, 'whisper-cli');
    Logger.overrideLogger(
      new StructuredLogger(['error'], {
        service: 'test',
        version: '0',
        buildId: 'b',
        profile: 'pilot',
      }),
    );
    vi.spyOn(process.stderr, 'write').mockImplementation((line) => {
      lines.push(String(line));
      return true;
    });
  });
  afterEach(() => {
    vi.restoreAllMocks();
    Logger.overrideLogger(true);
    process.env['PATH'] = path;
    delete process.env['WITNESS_WHISPER_BIN'];
  });
  afterAll(() => rmSync(bin, { recursive: true, force: true }));

  it.each([
    [
      'FFmpeg fails',
      `${quoting}; exit 69`,
      'exit 0',
      'ffmpeg transcode failed: Error, exit code 69',
    ],
    [
      'the recogniser fails',
      'exit 0',
      `${quoting}; exit 3`,
      'whisper-cli failed: Error, exit code 3',
    ],
    ['the recogniser is killed', 'exit 0', `${quoting}; kill -9 $$`, 'signal SIGKILL'],
    [
      'its output is not readable',
      'exit 0',
      `while [ "$1" != -of ]; do shift; done; echo '${PRIVATE}' > "$2.json"`,
      'Local transcription failed: Error',
    ],
  ])('logs how it ended and nothing it printed when %s', async (_name, ffmpeg, whisper, says) => {
    program('ffmpeg', ffmpeg);
    program('whisper-cli', whisper);
    const shown = await transcribe();

    expect(lines.join('')).toContain(says);
    expect(lines.join('')).not.toContain(PRIVATE);
    expect(shown).not.toBe('succeeded');
    expect(shown).not.toContain(PRIVATE);
  });
});
