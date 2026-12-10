/**
 * Whether a pull request is the calling run's own, for work-order mode's `pr.merge`
 * (forge `dispatch.ts`, policy `own-pr`). The answer comes from what Archon recorded for
 * the run when it started, never from the request: the run must be running, the pull
 * request must be in the run's registered repository, and its head must be the branch of
 * the worktree Archon created for the run or one of its ancestors (the `--branch` the
 * launcher named). Each read is one row; nothing here writes.
 */
import type { ForgePrRecord } from '@archon/forge/operations';
import { remoteNamesRepository } from '@archon/forge/dispatch';
import { closeDatabase } from '@archon/core/db/connection';
import { createCliWorkflowHost } from '../utils/workflow-host';

/** Why run `runId` may not merge `pr`, or undefined when `pr` is its own. */
export async function runOwnPullRequestDenial(
  runId: string,
  pr: ForgePrRecord
): Promise<string | undefined> {
  try {
    const { store } = (await createCliWorkflowHost()).deps;
    let run = await store.getWorkflowRun(runId);
    if (run === null) return `run ${runId} is not recorded on this host`;
    if (run.status !== 'running') return `run ${runId} is ${run.status}, not running`;
    const { findLatestByCodebaseAndWorkingPath } = await import(
      '@archon/core/db/isolation-environments'
    );
    const branches: string[] = [];
    // A `workflow:` child shares its parent's checkout, so the run tree's checkouts all count.
    for (let depth = 0; run !== null && depth < 16; depth++) {
      if (run.codebase_id !== null && run.working_path !== null) {
        const codebase = await store.getCodebase(run.codebase_id);
        const repositoryUrl = codebase?.repository_url ?? null;
        if (repositoryUrl === null || !remoteNamesRepository(repositoryUrl, pr.repo)) {
          return `pull request ${String(pr.number)} is not in the run's registered repository`;
        }
        const environment = await findLatestByCodebaseAndWorkingPath(
          run.codebase_id,
          run.working_path,
          new Date()
        );
        if (environment !== null) branches.push(environment.branch_name);
      }
      run = run.parent_run_id === null ? null : await store.getWorkflowRun(run.parent_run_id);
    }
    if (branches.length === 0) return `run ${runId} has no recorded worktree branch`;
    return branches.includes(pr.head)
      ? undefined
      : `pull request ${String(pr.number)}'s head ${pr.head} is not the run's branch (${branches.join(', ')})`;
  } catch (error) {
    // Fail closed: a run whose record cannot be read merges nothing in work-order mode.
    const reason = error instanceof Error ? error.message : String(error);
    return `the run's record could not be read: ${reason}`;
  } finally {
    await closeDatabase();
  }
}
