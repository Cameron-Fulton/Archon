// @archon-test-isolated
/**
 * Work-order mode merges only the calling run's own pull request. These tests stand in for
 * the run store and the worktree records with fixed rows.
 */
import { afterEach, expect, mock, test } from 'bun:test';
import type { ForgePrRecord } from '@archon/forge/operations';

interface RunRow {
  id: string;
  status: string;
  codebase_id: string | null;
  working_path: string | null;
  parent_run_id: string | null;
}

let runs: Record<string, RunRow> = {};
let branches: Record<string, string> = {};
let repositoryUrl: string | null = 'https://github.com/team/repo.git';
let failStore = false;

mock.module('../utils/workflow-host', () => ({
  createCliWorkflowHost: async () => ({
    deps: {
      store: {
        getWorkflowRun: async (id: string) => {
          if (failStore) throw new Error('database unavailable');
          return runs[id] ?? null;
        },
        getCodebase: async (id: string) => ({ id, repository_url: repositoryUrl }),
      },
    },
  }),
}));
const connection = { ...(await import('@archon/core/db/connection')) };
mock.module('@archon/core/db/connection', () => ({
  ...connection,
  closeDatabase: async () => undefined,
}));
const environments = { ...(await import('@archon/core/db/isolation-environments')) };
mock.module('@archon/core/db/isolation-environments', () => ({
  ...environments,
  findLatestByCodebaseAndWorkingPath: async (_codebase: string, workingPath: string) =>
    branches[workingPath] === undefined ? null : { branch_name: branches[workingPath] },
}));

const { runOwnPullRequestDenial } = await import('./forge-own-pr');

const repo = { host: 'github.com', path: 'team/repo' };
const pr = (head: string, target = repo): ForgePrRecord => ({
  schemaVersion: 1,
  repo: target,
  number: 12,
  url: `https://github.com/${target.path}/pull/12`,
  head,
  base: 'dev',
  is_draft: false,
  state: 'open',
  head_repo: target,
  head_revision: null,
  base_revision: null,
  maintainer_can_modify: null,
});
const run = (id: string, extra: Partial<RunRow> = {}): RunRow => ({
  id,
  status: 'running',
  codebase_id: 'cb-1',
  working_path: `/worktrees/${id}`,
  parent_run_id: null,
  ...extra,
});

afterEach(() => {
  runs = {};
  branches = {};
  repositoryUrl = 'https://github.com/team/repo.git';
  failStore = false;
});

test("accepts the pull request on the run's own worktree branch", async () => {
  runs = { 'run-1': run('run-1') };
  branches = { '/worktrees/run-1': 'archon/task-archon-deliver-7-1' };
  expect(await runOwnPullRequestDenial('run-1', pr('archon/task-archon-deliver-7-1'))).toBe(
    undefined
  );
});

test("accepts the branch of a parent run's worktree for a workflow: child", async () => {
  runs = {
    child: run('child', { working_path: '/worktrees/shared', parent_run_id: 'root' }),
    root: run('root', { working_path: '/worktrees/root' }),
  };
  branches = { '/worktrees/root': 'archon/task-root' };
  expect(await runOwnPullRequestDenial('child', pr('archon/task-root'))).toBe(undefined);
});

test.each<[string, () => void, ForgePrRecord, string]>([
  [
    'another branch',
    () => {
      runs = { 'run-1': run('run-1') };
      branches = { '/worktrees/run-1': 'archon/task-mine' };
    },
    pr('archon/task-someone-else'),
    "is not the run's branch",
  ],
  [
    'another repository',
    () => {
      runs = { 'run-1': run('run-1') };
      branches = { '/worktrees/run-1': 'archon/task-mine' };
    },
    pr('archon/task-mine', { host: 'github.com', path: 'other/repo' }),
    "not in the run's registered repository",
  ],
  [
    'a run that is no longer running',
    () => {
      runs = { 'run-1': run('run-1', { status: 'completed' }) };
      branches = { '/worktrees/run-1': 'archon/task-mine' };
    },
    pr('archon/task-mine'),
    'is completed, not running',
  ],
  ['an unknown run', () => {}, pr('archon/task-mine'), 'is not recorded'],
  [
    'a run with no recorded worktree',
    () => {
      runs = { 'run-1': run('run-1') };
    },
    pr('archon/task-mine'),
    'has no recorded worktree branch',
  ],
  [
    'a project with no registered repository',
    () => {
      runs = { 'run-1': run('run-1') };
      branches = { '/worktrees/run-1': 'archon/task-mine' };
      repositoryUrl = null;
    },
    pr('archon/task-mine'),
    "not in the run's registered repository",
  ],
  [
    'a store that cannot be read',
    () => {
      failStore = true;
    },
    pr('archon/task-mine'),
    'could not be read',
  ],
])('refuses %s', async (_label, setUp, request, reason) => {
  setUp();
  expect(await runOwnPullRequestDenial('run-1', request)).toContain(reason);
});
