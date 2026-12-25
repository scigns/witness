import { describe, expect, it } from 'vitest';

import { actorAttribution } from './actor.js';

describe('actorAttribution', () => {
  it.each([
    ['human', 'user:6f0c', 'verified_account'],
    ['human', 'session_join:pseudonymous:1', 'self_declared'],
    ['human', 'dev:Ana', 'self_declared'],
    ['human', null, 'unverified_history'],
    ['model', 'model:ollama:qwen2.5:1.5b', 'automated'],
    ['system', 'system:job-recovery', 'automated'],
    ['system', null, 'automated'],
  ])('%s with subject %s is %s', (kind, subject, expected) => {
    expect(actorAttribution({ kind, subject })).toBe(expected);
  });
});
