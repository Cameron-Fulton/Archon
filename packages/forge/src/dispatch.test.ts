import { describe, expect, test } from 'bun:test';
import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { trackTempRoots } from '@archon/paths/test-utils';
import { discoverPlugins } from './discovery';
import { checkForgeAccess, dispatchForge, WORK_ORDER_POLICY } from './dispatch';
import { repoRefSchema, type RepoRef } from './identity';
import { forgeRequestSchema, type ForgeRequest } from './operations';

const fixture = join(import.meta.dir, 'fixtures', 'test-plugin.ts');

test.each(['github.com', 'ghes.example.test'])(
  'retains HTTPS :443 authority from a released normalized resolver on %s',
  async host => {
    const discovery = await discoverPlugins({
      config: {
        ...config('normalized-resolve'),
        hosts: { [host]: 'test', [`${host}:443`]: 'test' },
      },
      env: {},
    });
    const plugin = discovery.plugins[0];
    for (const claims of [[host], [`${host}:443`], [host, `${host}:443`]]) {
      const selected = {
        ...discovery,
        byHost: new Map(claims.map(claim => [claim, plugin])),
      };
      const result = await dispatchForge(
        { operationId: 'compat', op: 'resolve', remote: `https://${host}:443/team/repo.git` },
        { discovery: selected, env: {} }
      );
      const repo: RepoRef = {
        host: `${host}:443`,
        path: 'team/repo',
        ...(claims.includes(`${host}:443`) ? {} : { hostClaim: true }),
      };
      expect(result.response).toMatchObject({
        ok: true,
        result: { op: 'resolve', value: { kind: 'resolved', repo } },
      });
      if (
        !result.response.ok ||
        result.response.result.op !== 'resolve' ||
        result.response.result.value.kind !== 'resolved'
      )
        throw new Error('Expected repository');
      expect(result.response.result.value.repo).toEqual(repo);
      const qualified = await dispatchForge(
        {
          operationId: 'qualified-compat',
          op: 'repo.labels.list',
          repo: JSON.parse(JSON.stringify(result.response.result.value.repo)),
        },
        { discovery: selected, env: {} }
      );
      expect(qualified.response).toMatchObject({
        ok: true,
        result: { op: 'repo.labels.list', value: { repo, labels: [] } },
      });
    }
  }
);

test('qualified operations use the retained HTTPS claim and its credential configuration', async () => {
  const discovery = await discoverPlugins({
    config: {
      plugins: [
        {
          plugin: 'mutator',
          command: process.execPath,
          args: [join(import.meta.dir, 'fixtures', 'mutation-plugin.ts')],
        },
      ],
      hosts: { 'forge.example': { plugin: 'mutator', token_env: 'BARE_TOKEN' } },
      scanPath: false,
    },
    env: {},
  });
  const repo = repoRefSchema.parse(
    JSON.parse(
      JSON.stringify({
        host: 'forge.example:443',
        path: 'team/repo',
        hostClaim: true,
      })
    )
  );
  for (const request of [
    { operationId: 'labels', op: 'repo.labels.list', repo },
    { operationId: 'threads', op: 'pr.threads', ref: { repo, number: 1 } },
  ] as const) {
    const result = await dispatchForge(request, { discovery, env: { BARE_TOKEN: 'fixture' } });
    expect(result.response.ok).toBe(true);
    expect(result.credentialSource).toBe('BARE_TOKEN');
    expect(result.audit.target).toEqual('repo' in request ? repo : request.ref);
  }
  const missing = await dispatchForge(
    { operationId: 'missing', op: 'repo.labels.list', repo },
    { discovery, env: {} }
  );
  expect(missing.response).toMatchObject({ ok: false, error: { kind: 'no_credential' } });
});

test.each([
  'forge.example',
  'forge.example:8443',
  'forge.example:443:443',
  'user@forge.example:443',
  'forge.example/path:443',
  'forge.example?query:443',
  'forge.example#fragment:443',
])('rejects a host claim marker on invalid authority %s', host => {
  expect(repoRefSchema.safeParse({ host, path: 'team/repo', hostClaim: true }).success).toBe(false);
});

test.each([false, 'true', { host: 'forge.example', transport: 'https' }])(
  'rejects a non-marker host claim %j',
  hostClaim => {
    expect(
      repoRefSchema.safeParse({ host: 'forge.example:443', path: 'team/repo', hostClaim }).success
    ).toBe(false);
  }
);
function config(mode = 'ok') {
  return {
    plugins: [{ plugin: 'test', command: process.execPath, args: [fixture, '--mode', mode] }],
    scanPath: false,
  };
}

describe('forge plugin discovery and dispatch', () => {
  test('does not discover for an absent or local resolve target', async () => {
    const result = await dispatchForge(
      { operationId: 'local', op: 'resolve', remote: '/tmp/repo' },
      {
        config: { plugins: [{ plugin: 'test', command: '/definitely/missing' }], scanPath: false },
      }
    );
    expect(result.response).toEqual({
      operationId: 'local',
      ok: true,
      result: { op: 'resolve', value: { kind: 'none', forge: 'none' } },
    });
    expect(result.plugin).toBeNull();
  });

  test('performs metadata before an operation and preserves correlation in audit', async () => {
    const discovery = await discoverPlugins({ config: config() });
    const result = await dispatchForge(
      { operationId: 'resolve-ü', op: 'resolve', remote: 'git@forge.example:team/repo.git' },
      { discovery }
    );
    expect(result.response).toEqual({
      operationId: 'resolve-ü',
      ok: true,
      result: { op: 'resolve', value: { kind: 'none', forge: 'none' } },
    });
    expect(result.plugin).toEqual({ name: 'test', version: '1.0.0' });
    expect(result.audit.operationId).toBe('resolve-ü');
    expect(result.audit.result).toEqual({
      operationId: 'resolve-ü',
      ok: true,
      result: { op: 'resolve', value: { kind: 'none', forge: 'none' } },
    });
  });

  test('returns malformed stdout and exit classes as distinct protocol/process failures', async () => {
    const malformedDiscovery = await discoverPlugins({
      config: config('malformed'),
    });
    const malformed = await dispatchForge(
      { operationId: 'bad', op: 'resolve', remote: 'https://forge.example/a' },
      { discovery: malformedDiscovery }
    );
    expect(malformed.response).toMatchObject({ ok: false, error: { kind: 'invalid_response' } });

    const processDiscovery = await discoverPlugins({
      config: config('token-error'),
    });
    const failed = await dispatchForge(
      { operationId: 'failed', op: 'resolve', remote: 'https://forge.example/a' },
      { discovery: processDiscovery }
    );
    expect(failed.response).toMatchObject({
      ok: false,
      error: { kind: 'process_failed', exitCode: 7 },
    });
  });

  test('a failed plugin that prints the address it was given shows no credential', async () => {
    const remote = 'https://user:synthetic-secret@forge.example/a/b';
    const { response } = await dispatchForge(
      { operationId: 'failed', op: 'resolve', remote },
      { discovery: await discoverPlugins({ config: config('remote-error') }) }
    );
    if (response.ok) throw new Error('expected the plugin to fail');
    expect(response.error.message).toContain('forge.example/a/b');
    expect(response.error.message).not.toContain('synthetic-secret');
  });

  test('does not execute an undeclared operation', async () => {
    const discovery = await discoverPlugins({
      config: config('unsupported'),
    });
    const result = await dispatchForge(
      { operationId: 'unsupported', op: 'resolve', remote: 'https://forge.example/a' },
      { discovery }
    );
    expect(result.response).toMatchObject({ ok: false, error: { kind: 'unsupported_op' } });
  });

  test('does not ask a plugin that resolves remotes only to resolve an issue or pull request URL', async () => {
    const discovery = await discoverPlugins({ config: config() });
    const result = await dispatchForge(
      { operationId: 'web', op: 'resolve', remote: 'https://forge.example/a/b/pull/1', web: true },
      { discovery }
    );
    expect(result.response).toMatchObject({
      ok: false,
      error: {
        kind: 'unsupported_op',
        message: expect.stringContaining('issue or pull request URL'),
      },
    });
  });

  test('rejects duplicate host claims', async () => {
    await expect(
      discoverPlugins({
        config: {
          plugins: [
            { plugin: 'test', command: process.execPath, args: [fixture] },
            { plugin: 'other', command: process.execPath, args: [fixture, '--name', 'other'] },
          ],
          scanPath: false,
        },
      })
    ).rejects.toThrow();
  });

  test('requires and remaps only a declared credential', async () => {
    const discovery = await discoverPlugins({
      config: config('token'),
      env: { ...process.env, TEST_FORGE_TOKEN: 'secret' },
    });
    const missing = await dispatchForge(
      {
        operationId: 'missing',
        op: 'checks.state',
        ref: { repo: { host: 'forge.example', path: 'a/b' }, number: 1 },
      },
      { discovery, env: {} }
    );
    expect(missing.response).toMatchObject({ ok: false, error: { kind: 'no_credential' } });
    const present = await dispatchForge(
      { operationId: 'present', op: 'resolve', remote: 'https://forge.example/a' },
      { discovery, env: { TEST_FORGE_TOKEN: 'secret' } }
    );
    expect(present.response.ok).toBe(true);
  });
});

test('does not accept a success response for a different operation', async () => {
  const discovery = await discoverPlugins({ config: config() });
  const result = await dispatchForge(
    {
      operationId: 'wrong-op',
      op: 'checks.state',
      ref: { repo: { host: 'forge.example', path: 'team/repo' }, number: 42 },
    },
    { discovery }
  );
  expect(result.response).toMatchObject({ ok: false, error: { kind: 'invalid_response' } });
});

test.each(['bad-protocol', 'bad-metadata'])('refuses %s before operation dispatch', async mode => {
  const result = await dispatchForge(
    { operationId: 'handshake', op: 'resolve', remote: 'https://forge.example/team/repo' },
    { config: config(mode) }
  );
  expect(result.response).toMatchObject({ ok: false, error: { kind: 'invalid_response' } });
});

test('refuses resolved identity that differs from the selected host', async () => {
  const discovery = await discoverPlugins({
    config: config('wrong-resolve'),
  });
  const result = await dispatchForge(
    { operationId: 'wrong-identity', op: 'resolve', remote: 'https://forge.example/a/b' },
    { discovery }
  );
  expect(result.response).toMatchObject({ ok: false, error: { kind: 'invalid_response' } });
  expect(result.audit.target).toBeNull();
});

test('an older plugin refuses new work-item capability before executing it', async () => {
  const discovery = await discoverPlugins({ config: config('malformed') });
  const repo = { host: 'forge.example', path: 'group/team/repo' };
  const result = await dispatchForge(
    {
      operationId: 'unsupported-create',
      op: 'workitem.create',
      repo,
      title: 'Title',
      marker: 'marker',
      body: 'marker\nBody',
    },
    { discovery }
  );
  expect(result.response).toMatchObject({
    ok: false,
    error: { kind: 'unsupported_op' },
    mutation: { outcome: 'refused', target: repo },
  });
});

test.each([
  ['github-origin', 'http://ghes.example.test:8080', 'http://ghes.example.test:8080'],
  ['other-origin', 'http://ghes.example.test:8080', 'absent'],
  ['other-origin', 'http://user:private@ghes.example.test:8080', 'absent'],
])(
  'scopes the configured GitHub origin to selected GitHub operations (%s)',
  async (mode, origin, expected) => {
    const result = await dispatchForge(
      { operationId: 'origin', op: 'resolve', remote: 'https://forge.example/team/repo' },
      { config: config(mode), env: { GITHUB_URL: origin } }
    );
    expect(result.response).toEqual({
      operationId: 'origin',
      ok: false,
      error: { kind: 'forge_error', message: `${expected} (resolve)` },
    });
  }
);

describe('ARCHON_WORK_ORDER_MODE dispatch guard', () => {
  const repo = { host: 'github.com', path: 'owner/repo' };
  const ref = { repo, number: 7 };
  const failingPluginConfig = {
    plugins: [{ plugin: 'never-spawned', command: '/definitely/missing' }],
    scanPath: false,
  };

  const blockedRequests: [string, ForgeRequest][] = [
    ['workitem.view', { operationId: 'wo-1', op: 'workitem.view', ref }],
    ['workitem.list', { operationId: 'wo-2', op: 'workitem.list', repo, label: 'archon-triage' }],
    [
      'workitem.create',
      {
        operationId: 'wo-3',
        op: 'workitem.create',
        repo,
        title: 'T',
        body: '<!-- m -->\nB',
        marker: '<!-- m -->',
      },
    ],
    ['workitem.close', { operationId: 'wo-4', op: 'workitem.close', ref, reason: 'completed' }],
    ['workitem.edit-body', { operationId: 'wo-5', op: 'workitem.edit-body', ref, body: 'B' }],
    ['workitem.labels.set', { operationId: 'wo-6', op: 'workitem.labels.set', ref, labels: [] }],
    [
      'workitem.comments (issue)',
      { operationId: 'wo-7', op: 'workitem.comments', subject: { kind: 'issue', ref } },
    ],
    [
      'workitem.comment.upsert (issue)',
      {
        operationId: 'wo-8',
        op: 'workitem.comment.upsert',
        subject: { kind: 'issue', ref },
        marker: '<!-- m -->',
        body: '<!-- m -->\nhi',
      },
    ],
    [
      'workitem.label.add (issue)',
      { operationId: 'wo-9', op: 'workitem.label.add', subject: { kind: 'issue', ref }, name: 'x' },
    ],
    [
      'workitem.label.remove (issue)',
      {
        operationId: 'wo-10',
        op: 'workitem.label.remove',
        subject: { kind: 'issue', ref },
        name: 'x',
      },
    ],
    [
      'workitem.comment.upsert (pr)',
      {
        operationId: 'wo-11',
        op: 'workitem.comment.upsert',
        subject: { kind: 'pr', ref },
        marker: '<!-- m -->',
        body: '<!-- m -->\nhi',
      },
    ],
    [
      'workitem.label.add (pr)',
      { operationId: 'wo-12', op: 'workitem.label.add', subject: { kind: 'pr', ref }, name: 'x' },
    ],
    [
      'workitem.label.remove (pr)',
      {
        operationId: 'wo-13',
        op: 'workitem.label.remove',
        subject: { kind: 'pr', ref },
        name: 'x',
      },
    ],
    ['pr.threads', { operationId: 'wo-14', op: 'pr.threads', ref }],
    [
      'pr.thread.reply',
      { operationId: 'wo-15', op: 'pr.thread.reply', ref, thread: 'T1', body: 'hi' },
    ],
    ['pr.thread.resolve', { operationId: 'wo-16', op: 'pr.thread.resolve', ref, thread: 'T1' }],
    ['pr.reviews', { operationId: 'wo-17', op: 'pr.reviews', ref }],
    ['pr.edit-body', { operationId: 'wo-18', op: 'pr.edit-body', ref, body: 'updated' }],
    ['repo.labels.list', { operationId: 'wo-19', op: 'repo.labels.list', repo }],
    [
      'repo.label.ensure',
      {
        operationId: 'wo-20',
        op: 'repo.label.ensure',
        repo,
        name: 'bug',
        color: 'ff0000',
        description: 'Bug',
      },
    ],
    // Operations upstream added after the guard was written.
    [
      'workitem.assignee.add',
      { operationId: 'wo-21', op: 'workitem.assignee.add', ref, login: 'octo' },
    ],
    [
      'workitem.assignee.remove',
      { operationId: 'wo-22', op: 'workitem.assignee.remove', ref, login: 'octo' },
    ],
    [
      'workitem.label.added (issue)',
      {
        operationId: 'wo-23',
        op: 'workitem.label.added',
        subject: { kind: 'issue', ref },
        name: 'x',
      },
    ],
    [
      'workitem.opened',
      { operationId: 'wo-24', op: 'workitem.opened', repo, since: '2026-12-01T00:00:00Z' },
    ],
    ['workitem.search', { operationId: 'wo-25', op: 'workitem.search', repo, text: 'login' }],
    [
      'repo.overview',
      { operationId: 'wo-26', op: 'repo.overview', repo, since: '2026-12-01T00:00:00Z' },
    ],
    [
      'pr.review.submit',
      {
        operationId: 'wo-27',
        op: 'pr.review.submit',
        ref,
        commit: 'a'.repeat(40),
        key: 'review-1',
        summary: 'ok',
        comments: [],
      },
    ],
  ];

  test.each(blockedRequests)(
    'refuses %s before spawning any plugin when ARCHON_WORK_ORDER_MODE=1',
    async (_label, request) => {
      const result = await dispatchForge(request, {
        config: failingPluginConfig,
        env: { ARCHON_WORK_ORDER_MODE: '1' },
      });
      expect(result.plugin).toBeNull();
      expect(result.response).toMatchObject({
        operationId: request.operationId,
        ok: false,
        error: { kind: 'authorization' },
      });
      if (!result.response.ok) {
        expect(result.response.error.message).toContain('work-order mode ');
      }
    }
  );

  test('decides every operation the request schema accepts, and no other', () => {
    const schemaOps = forgeRequestSchema.options.map(option => option.shape.op.value).sort();
    expect(Object.keys(WORK_ORDER_POLICY).sort()).toEqual(schemaOps);
  });

  const workOrderEnv = (extra: Record<string, string> = {}) => ({
    ARCHON_WORK_ORDER_MODE: '1',
    ...extra,
  });
  const guarded = async (request: ForgeRequest, env: Record<string, string>) =>
    dispatchForge(request, { config: failingPluginConfig, env });
  const refusedByGuard = (result: Awaited<ReturnType<typeof dispatchForge>>): boolean =>
    !result.response.ok &&
    result.response.error.kind === 'authorization' &&
    result.response.error.message.startsWith('work-order mode ');

  test.each<[string, ForgeRequest]>([
    ['pr.close', { operationId: 'wo-close', op: 'pr.close', ref }],
    [
      'attachment.put',
      {
        operationId: 'wo-attach',
        op: 'attachment.put',
        repo,
        contentType: 'image/png',
        content: Buffer.from('png').toString('base64'),
      },
    ],
  ])('refuses %s in work-order mode', async (_label, request) => {
    expect(refusedByGuard(await guarded(request, workOrderEnv()))).toBe(true);
  });

  test.each<[string, ForgeRequest]>([
    [
      'comment.upsert',
      {
        operationId: 'wo-comment',
        op: 'comment.upsert',
        ref,
        marker: '<!-- m -->',
        body: '<!-- m -->\nverdict',
      },
    ],
    [
      'pr.merge',
      {
        operationId: 'wo-merge',
        op: 'pr.merge',
        ref,
        method: 'squash',
        conditions: { head: 'a'.repeat(40) },
      },
    ],
    ['pr.files', { operationId: 'wo-files', op: 'pr.files', ref }],
    ['actor.self', { operationId: 'wo-actor', op: 'actor.self', repo }],
  ])('lets %s past the work-order guard', async (_label, request) => {
    expect(refusedByGuard(await guarded(request, workOrderEnv()))).toBe(false);
  });

  const repoFile = (target: RepoRef): ForgeRequest => ({
    operationId: 'wo-file',
    op: 'repo.file',
    repo: target,
    path: 'README.md',
    revision: 'a'.repeat(40),
  });

  test.each<[string, Record<string, string>]>([
    ['no run repository', {}],
    ['an empty run repository', { ARCHON_RUN_REPOSITORY: '' }],
    ['a null run repository', { ARCHON_RUN_REPOSITORY: 'null' }],
    ['an unreadable run repository', { ARCHON_RUN_REPOSITORY: '{not json' }],
    [
      'another named repository',
      {
        ARCHON_RUN_REPOSITORY: JSON.stringify({ repo: { host: 'github.com', path: 'other/repo' } }),
      },
    ],
    [
      'another remote',
      { ARCHON_RUN_REPOSITORY: JSON.stringify({ remote: 'https://github.com/other/repo.git' }) },
    ],
  ])('refuses repo.file with %s', async (_label, extra) => {
    expect(refusedByGuard(await guarded(repoFile(repo), workOrderEnv(extra)))).toBe(true);
  });

  test.each<[string, string]>([
    ['a named repository', JSON.stringify({ repo: { host: 'GitHub.com', path: 'Owner/Repo' } })],
    ['an https remote', JSON.stringify({ remote: 'https://github.com/owner/repo.git' })],
    ['an scp-style remote', JSON.stringify({ remote: 'git@github.com:Owner/repo.git' })],
  ])('lets repo.file of the run repository past the guard, given %s', async (_label, raw) => {
    const result = await guarded(repoFile(repo), workOrderEnv({ ARCHON_RUN_REPOSITORY: raw }));
    expect(refusedByGuard(result)).toBe(false);
  });

  test('outside work-order mode, pr.close and repo.file reach dispatch', async () => {
    for (const request of [
      { operationId: 'free-close', op: 'pr.close', ref } satisfies ForgeRequest,
      repoFile({ host: 'github.com', path: 'anyone/else' }),
    ]) {
      expect(refusedByGuard(await guarded(request, {}))).toBe(false);
    }
  });

  // A work-order agent merges only the pull request its own run opened; the host reads the
  // pull request through the plugin and asks the run's record (`ownPullRequest`).
  describe('pr.merge in work-order mode', () => {
    const mergeRepo = { host: 'forge.example', path: 'team/repo' };
    const merge: ForgeRequest = {
      operationId: 'wo-own-merge',
      op: 'pr.merge',
      ref: { repo: mergeRepo, number: 4 },
      method: 'squash',
      conditions: { head: 'a'.repeat(40) },
    };
    const mergeDiscovery = (extra: string[] = []) =>
      discoverPlugins({
        config: {
          plugins: [
            {
              plugin: 'mutator',
              command: process.execPath,
              args: [
                join(import.meta.dir, 'fixtures', 'mutation-plugin.ts'),
                '--mode',
                'merge-view',
                ...extra,
              ],
            },
          ],
          hosts: { 'forge.example': { plugin: 'mutator', token_env: 'BARE_TOKEN' } },
          scanPath: false,
        },
        env: {},
      });
    const env = { ARCHON_WORK_ORDER_MODE: '1', BARE_TOKEN: 'fixture' };

    test('refuses when the host cannot say which pull request is the run’s own', async () => {
      const result = await dispatchForge(merge, { discovery: await mergeDiscovery(), env });
      expect(result.response).toMatchObject({ ok: false, error: { kind: 'authorization' } });
      if (!result.response.ok) {
        expect(result.response.error.message).toContain('cannot tell which pull request');
      }
    });

    test('merges the run’s own pull request, judged from the forge’s answer', async () => {
      const seen: { head: string; number: number }[] = [];
      const result = await dispatchForge(merge, {
        discovery: await mergeDiscovery(),
        env,
        ownPullRequest: async pr => {
          seen.push({ head: pr.head, number: pr.number });
          return undefined;
        },
      });
      expect(seen).toEqual([{ head: 'feature', number: 4 }]);
      expect(result.response.ok).toBe(true);
    });

    test('refuses another pull request, naming the run’s reason', async () => {
      const result = await dispatchForge(merge, {
        discovery: await mergeDiscovery(),
        env,
        ownPullRequest: async () => "head feature is not the run's branch",
      });
      expect(result.response).toMatchObject({ ok: false, error: { kind: 'authorization' } });
      if (!result.response.ok) {
        expect(result.response.error.message).toContain("not the run's branch");
      }
    });

    test('refuses a pull request whose head is in a fork, before asking the run', async () => {
      let asked = false;
      const result = await dispatchForge(merge, {
        discovery: await mergeDiscovery(['--head-repo', 'intruder/repo']),
        env,
        ownPullRequest: async () => {
          asked = true;
          return undefined;
        },
      });
      expect(asked).toBe(false);
      expect(result.response).toMatchObject({ ok: false, error: { kind: 'authorization' } });
    });

    test('outside work-order mode merges without asking', async () => {
      const result = await dispatchForge(merge, {
        discovery: await mergeDiscovery(),
        env: { BARE_TOKEN: 'fixture' },
      });
      expect(result.response.ok).toBe(true);
    });
  });

  test('still dispatches pull request operations when ARCHON_WORK_ORDER_MODE=1', async () => {
    const discovery = await discoverPlugins({
      config: {
        plugins: [
          {
            plugin: 'mutator',
            command: process.execPath,
            args: [join(import.meta.dir, 'fixtures', 'mutation-plugin.ts')],
          },
        ],
        hosts: { 'forge.example': { plugin: 'mutator', token_env: 'BARE_TOKEN' } },
        scanPath: false,
      },
      env: {},
    });
    const prRepo = { host: 'forge.example', path: 'team/repo' };
    const result = await dispatchForge(
      {
        operationId: 'wo-pr-comments',
        op: 'workitem.comments',
        subject: { kind: 'pr', ref: { repo: prRepo, number: 1 } },
      },
      { discovery, env: { ARCHON_WORK_ORDER_MODE: '1', BARE_TOKEN: 'fixture' } }
    );
    // Must pass the work-order guard and reach plugin dispatch rather than failing with authorization.
    if (!result.response.ok) {
      expect(result.response.error.kind).not.toBe('authorization');
    }
  });
});

const trackTempRoot = trackTempRoots();

/** A directory holding `archon-forge-test`, a script that runs the fixture without the operation. */
function scannedFixtureDir(): string {
  const dir = trackTempRoot(mkdtempSync(join(tmpdir(), 'forge-remedy-')));
  const executable = join(dir, 'archon-forge-test');
  writeFileSync(
    executable,
    `#!/bin/sh\nexec "${process.execPath}" --no-env-file "${fixture}" --mode unsupported "$@"\n`
  );
  chmodSync(executable, 0o755);
  return dir;
}

// The generic unsupported_op remedy names what runs the plugin, never a configured entry's
// args, and leaves who owns it to `archon plugin list`.
test.skipIf(process.platform === 'win32').each([
  [
    'plugins-directory',
    (dir: string) => ({ pluginsDir: dir }),
    (dir: string) => [join(dir, 'archon-forge-test'), '`archon plugin update <id>`', 'replace it'],
  ],
  [
    'plugin-dir',
    (dir: string) => ({ config: { pluginDirs: [dir], scanPath: false } }),
    (dir: string) => [join(dir, 'archon-forge-test'), '`archon plugin update <id>`', 'replace it'],
  ],
  [
    'configured',
    () => ({
      config: {
        plugins: [
          {
            plugin: 'test',
            command: process.execPath,
            args: [fixture, '--mode', 'unsupported', '--api-key=sentinel-secret'],
          },
        ],
        scanPath: false,
      },
    }),
    () => ['`forge` entry for plugin test', '`archon plugin update <id>`', 'replace it'],
  ],
  [
    'source',
    () => ({
      config: { scanPath: false },
      sourcePlugins: [
        { name: 'test', command: process.execPath, args: [fixture, '--mode', 'unsupported'] },
      ],
    }),
    () => ['Update Archon'],
  ],
] as const)(
  'an unsupported_op remedy for a plugin from %s names what runs it',
  async (_origin, options, says) => {
    const dir = scannedFixtureDir();
    const check = await checkForgeAccess(
      { host: 'forge.example', operations: ['pr.merge'] },
      { ...options(dir), env: {} }
    );
    if (check.ok) throw new Error('Expected a refusal');
    expect(check.error.kind).toBe('unsupported_op');
    for (const text of says(dir)) expect(check.remedy).toContain(text);
    expect(check.remedy).not.toContain('sentinel-secret');
  }
);
