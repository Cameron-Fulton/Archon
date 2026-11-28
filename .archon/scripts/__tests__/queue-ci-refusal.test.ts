import { expect, test } from 'bun:test';
import { removeTempTree } from '@archon/paths/test-utils';
import { createHash } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const gate = resolve(import.meta.dir, '../../workflows/sdlc/merge-queue/scripts/merge-action.ts');
const url = 'https://github.com/SearchActions/fathom/pull/42';
const head = 'a'.repeat(40);
const plan = {
  repository: 'SearchActions/fathom',
  base: 'main',
  base_sha: 'b'.repeat(40),
  method: 'squash',
  pull_requests: [{ number: 42, url, head_sha: head }],
  evidence: [],
  reasons: [],
};

function readGate(
  assessment: Record<string, unknown> = {},
  planChanges = {},
  mode = 'preview'
): Record<string, unknown> {
  const folder = mkdtempSync(join(tmpdir(), 'archon-queue-ci-refusal-'));
  try {
    const bytes = JSON.stringify({ ...plan, ...planChanges });
    const digest = createHash('sha256').update(bytes).digest('hex');
    writeFileSync(join(folder, 'merge-plan.json'), bytes);
    const result = Bun.spawnSync([process.execPath, gate], {
      env: {
        ...process.env,
        ARTIFACTS_DIR: folder,
        INPUTS_ACTION: 'gate',
        INPUTS_MODE: mode,
        INPUTS_MERGE_METHOD: 'squash',
        INPUTS_ASSESSMENT: JSON.stringify({
          eligible: false, ci_only_refusal: true, method: 'squash', ci_requirement: 'required',
          checks_state: 'failing', review_verified: true, validation_verified: true,
          holds: [], plan_digest: digest, ...assessment,
        }),
      },
      stdout: 'pipe',
      stderr: 'pipe',
    });
    if (result.exitCode !== 0) throw new Error(result.stderr.toString());
    return JSON.parse(result.stdout.toString()) as Record<string, unknown>;
  } finally {
    removeTempTree(folder);
  }
}

test('binds a CI-only refusal to a single preview head while keeping the merge gate closed', () => {
  expect(readGate()).toMatchObject({
    ready: false,
    ci_only_refusal: { pr_url: url, head_sha: head },
  });
  for (const result of [
    readGate({ ci_only_refusal: false }),
    readGate({ plan_digest: '1'.repeat(64) }),
    readGate({ review_verified: false }),
    readGate({ validation_verified: false }),
    readGate({ checks_state: 'pending' }),
    readGate({ holds: [{}] }),
    readGate({}, { reasons: ['non-CI refusal'] }),
    readGate({}, { evidence: [{}] }),
    readGate({}, { pull_requests: [...plan.pull_requests, { number: 43, url: url + '3', head_sha: 'c'.repeat(40) }] }),
    readGate({}, {}, 'auto'),
  ]) {
    expect(result.ready).toBe(false);
    expect(result).not.toHaveProperty('ci_only_refusal');
  }
});
