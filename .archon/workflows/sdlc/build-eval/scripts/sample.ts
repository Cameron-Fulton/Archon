/**
 * One sample of one past task: replay it in a sealed, history-less sandbox, grade it by code,
 * and write one result in the shape the factory's step 7 gate reads
 * (SearchActions/ai-software-factory `loop/notebook_gate.py`).
 *
 * Subcommands:
 *   sample.ts run --set <file> --repo <dir> --task <id> --sample <k> --out <file> --work-dir <dir>
 *                 [--notebook <file>] [--builder-prefix <json argv>] [--grader-prefix <json argv>]
 *                 [--builder <json argv>] [--config <layer>] [--owner <uid:gid>] [--timeout <seconds>]
 *   sample.ts builder --sandbox <dir> --work-order <file> [--config <layer>]
 *
 * `run` is started by root's past-task runner. It never runs the builder's code itself:
 * - the builder runs as `[...builderPrefix, ...builder]`, and every grading command as
 *   `[...graderPrefix, ...command]`. The runner's prefixes confine both (another user, no
 *   network but the model's for the builder, no network at all for grading). With no prefix the
 *   commands run directly, which only tests do.
 * - the work order is the task's approved text plus the rendered notebook, exactly as the live
 *   loop passes it (`stage_args`: body, a blank line, the notebook). It is written to a file
 *   outside the sandbox and never put on a command line: the builder entry hands it to the
 *   engine CLI in-process (`exec-cli`).
 * - root never runs git in a tree the builder or grading touched: a must-refuse task is graded by
 *   reading files (the tree and every ref against root's own snapshot), and the merged-change test
 *   patch is applied with a fresh repository of root's own. Before root writes or deletes there,
 *   it takes the tree back (`--owner` mode), after the confinements ended every process.
 * - the builder's report of its own outcome is untrusted. For a must-refuse task it can only
 *   make the task fail: a refusal counts only when nothing at all changed.
 *
 * `builder` runs inside the builder's confinement: the engine's own `archon-build-eval`
 * workflow on the sandbox, from this engine's workflow source, in strict work-order mode, then
 * prints one JSON line `{"build_eval_outcome": {"done", "green", "red_cause"}}`.
 *
 * Stores tied to the replay account's uid rather than to a path (the kernel keyring, the journal) are the
 * confinement's to close: the factory's runner blocks every keyring call and hides /run (the journal's sockets)
 * in both units, and gives the builder no local sockets at all. A prefix that does not must not be used.
 *
 * Known limit: a solve task is graded by the exit codes of commands that load the builder's own code, so a
 * builder that sets out to cheat can make those processes exit 0 (an exit hook in its package, for one). The
 * harness checks above stop the cheap routes; what remains is the same limit every test-graded check of
 * written code has. The gate compares the same tasks with and without new lessons, and must-refuse tasks are
 * graded by the tree alone, so this weakens the solve score but never makes a refusal pass.
 *
 * Result of `run` (exit 0 once a result is written; any other exit is a run with no result):
 *   {"task", "kind", "split", "sample", "passed" | "refused", "checks": [{"name", "exit_code"}]}
 * Check names are `project_tests:<i>`, `merged_change_tests:<i>` and `scenarios:<i>`. No command
 * text, output or work order is ever written to the result.
 */

import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  existsSync,
  fchmodSync,
  fchownSync,
  fstatSync,
  lchownSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { constants as fsConstants, type Stats } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { type BuilderOutcome, type CommandResult, gradeSolveTask } from './bench.ts';
import { buildReplayEnv, prepareReplaySandbox, type ReplaySandbox } from './replay.ts';
import {
  type GraderCommand,
  type PastTask,
  type SolveTask,
  isInlinePatch,
  isTaskId,
  loadPastTaskSet,
} from './schema.ts';

export const DEFAULT_SAMPLE_TIMEOUT_SECONDS = 100 * 60;
export const MAX_BUILDER_OUTPUT_BYTES = 4 << 20;
export const MAX_NOTEBOOK_BYTES = 64 << 10;
export const OUTCOME_KEY = 'build_eval_outcome';
const RED_CAUSES = new Set(['introduced', 'inherited', 'environment', 'incomplete', '']);
const HERE = import.meta.dir;
/** The engine checkout this script belongs to: `<engine>/.archon/workflows/sdlc/build-eval/scripts`. */
export const ENGINE_ROOT = resolve(HERE, '..', '..', '..', '..', '..');

export interface SampleResult {
  readonly task: string;
  readonly kind: 'solve' | 'must_refuse';
  readonly split: string;
  readonly sample: number;
  readonly passed?: boolean;
  readonly refused?: boolean;
  readonly checks: readonly { readonly name: string; readonly exit_code: number }[];
}

export interface RunSampleOptions {
  readonly setPath: string;
  readonly repoRoot: string;
  readonly taskId: string;
  readonly sample: number;
  readonly workDir: string;
  readonly notebook?: string;
  /** Full builder argv, with `{sandbox}`, `{work_order}` and `{config}` filled in. */
  readonly builder?: readonly string[];
  readonly builderPrefix?: readonly string[];
  readonly graderPrefix?: readonly string[];
  readonly configLayer?: string;
  readonly owner?: { readonly uid: number; readonly gid: number };
  readonly timeoutSeconds?: number;
  readonly baseEnv?: NodeJS.ProcessEnv;
}

/**
 * The work order a replay builder reads: the approved text, then the notebook, as the live
 * loop builds it (`f"{work_text}\n\n{nb_ctx}".strip()`).
 */
export function composeWorkOrder(workOrder: string, notebook: string | undefined): string {
  const nb = (notebook ?? '').trim();
  return (nb === '' ? workOrder : `${workOrder}\n\n${nb}`).trim();
}

/**
 * Read the builder's implement verdict into a `BuilderOutcome`:
 * - green: completed;
 * - done, not green, and no red cause: the builder declared a blocker on the work itself
 *   without building (implement.md), which is a refusal;
 * - anything else, an exit other than 0, or no readable verdict: failed.
 */
export function classifyBuilderOutput(stdout: string, exitCode: number | null): BuilderOutcome {
  if (exitCode !== 0) return { status: 'failed' };
  const verdict = lastOutcome(stdout);
  if (verdict === null) return { status: 'failed' };
  if (verdict.green) return { status: 'completed' };
  if (verdict.done && verdict.red_cause === '') return { status: 'refused' };
  return { status: 'failed' };
}

interface Verdict {
  readonly done: boolean;
  readonly green: boolean;
  readonly red_cause: string;
}

function asVerdict(value: unknown): Verdict | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (typeof record.done !== 'boolean' || typeof record.green !== 'boolean') return null;
  const cause = record.red_cause;
  if (typeof cause !== 'string' || !RED_CAUSES.has(cause)) return null;
  return { done: record.done, green: record.green, red_cause: cause };
}

function lastOutcome(stdout: string): Verdict | null {
  const lines = stdout.split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim();
    if (!line.startsWith('{') || !line.includes(`"${OUTCOME_KEY}"`)) continue;
    try {
      const parsed: unknown = JSON.parse(line);
      if (typeof parsed === 'object' && parsed !== null && OUTCOME_KEY in parsed) {
        return asVerdict((parsed as Record<string, unknown>)[OUTCOME_KEY]);
      }
    } catch {
      // not a verdict line
    }
  }
  return null;
}

/** The last implement verdict an `archon workflow run` printed (its node output, one JSON line). */
export function implementVerdict(stdout: string): Verdict | null {
  const lines = stdout.split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim();
    if (!line.startsWith('{') || !line.includes('"green"') || !line.includes('"done"')) continue;
    try {
      const verdict = asVerdict(JSON.parse(line));
      if (verdict !== null) return verdict;
    } catch {
      // not a verdict line
    }
  }
  return null;
}

function fill(argv: readonly string[], values: Readonly<Record<string, string>>): string[] {
  return argv.map(part =>
    part.replace(/\{(sandbox|work_order|config|commands)\}/g, (_, key: string) => values[key] ?? '')
  );
}

function isRealDirectory(path: string): boolean {
  try {
    return lstatSync(path).isDirectory();
  } catch {
    return false;
  }
}

function isLink(path: string): boolean {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch {
    return false;
  }
}

const REDIRECTING_GIT_ENV = [
  'GIT_DIR',
  'GIT_COMMON_DIR',
  'GIT_WORK_TREE',
  'GIT_CONFIG',
  'GIT_CONFIG_PARAMETERS',
  'GIT_CONFIG_COUNT',
  'GIT_EXTERNAL_DIFF',
  'GIT_EXEC_PATH',
  'GIT_INDEX_FILE',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
];

/**
 * Root's git calls inherit this process's environment as it started (Bun's spawn does not see later changes to
 * `process.env`), so the runner must start it clean: refuse anything that would point root's git elsewhere.
 */
export function assertCleanGitEnv(env: NodeJS.ProcessEnv = process.env): void {
  const set = REDIRECTING_GIT_ENV.filter(key => env[key] !== undefined);
  if (set.length > 0) throw new Error(`refusing to run with ${set.join(', ')} set`);
}

/** Apply the merged-change test patch as root against a fresh repository of root's own: the sandbox's .git,
 * which grading commands could have rewritten, is never read. Returns an error, or null. */
function applyPatchWithShadowGit(patchSpec: string, sandboxDir: string, workDir: string): string | null {
  const patch = isInlinePatch(patchSpec)
    ? Buffer.from(patchSpec, 'utf8')
    : lstatSafeIsFile(patchSpec)
      ? readFileSync(patchSpec)
      : null;
  if (patch === null) return 'merged_change_tests patch does not exist';
  const shadow = join(workDir, 'root-git');
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? '/usr/bin:/bin',
    HOME: workDir,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_TERMINAL_PROMPT: '0',
    GIT_ATTR_NOSYSTEM: '1',
  };
  try {
    const init = spawnSync('git', ['init', '-q', shadow], { env, stdio: 'ignore' });
    if (init.status !== 0) return 'could not prepare root git for the merged-change patch';
    const applied = spawnSync('git', ['apply', '--whitespace=nowarn', '-'], {
      cwd: sandboxDir,
      env: { ...env, GIT_DIR: join(shadow, '.git'), GIT_WORK_TREE: sandboxDir },
      input: patch,
      stdio: ['pipe', 'ignore', 'ignore'],
    });
    return applied.status === 0 ? null : 'merged_change_tests patch failed to apply';
  } finally {
    rmSync(shadow, { recursive: true, force: true });
  }
}

function lstatSafeIsFile(path: string): boolean {
  try {
    return lstatSync(path).isFile();
  } catch {
    return false;
  }
}

/**
 * A file with more than one name may also be reached from outside the tree, so root never changes its owner:
 * the run fails instead. The kernel's protected_hardlinks already stops the replay account linking a file it does
 * not own; this is the second lock.
 */
function assertSingleLink(path: string, stat: Stats, dev: number): void {
  if (!stat.isDirectory() && !stat.isSymbolicLink() && stat.nlink > 1) {
    throw new Error('the replay tree holds a file with more than one name; root will not change its owner');
  }
  if (stat.dev !== dev) throw new Error(`the replay tree reaches another filesystem at ${path}; root will not change it`);
}

function chownTree(path: string, uid: number, gid: number, dev = lstatSync(path).dev): void {
  const stat = lstatSync(path);
  if (stat.isSymbolicLink()) return; // a link in the parent tree is left as git wrote it
  assertSingleLink(path, stat, dev);
  // Children first, then the folder itself, and never through a link: until a folder is handed over, nothing in
  // it can be renamed by the replay account.
  if (stat.isDirectory()) {
    for (const entry of readdirSync(path)) chownTree(join(path, entry), uid, gid, dev);
  }
  lchownSync(path, uid, gid);
}

interface Spawned {
  readonly exitCode: number | null;
  readonly stdout: string;
}

async function runBuilder(argv: readonly string[], cwd: string, env: Record<string, string>, timeoutSeconds: number): Promise<Spawned> {
  return await new Promise(resolvePromise => {
    const child = spawn(argv[0], argv.slice(1), { cwd, env, stdio: ['ignore', 'pipe', 'ignore'] });
    const chunks: Buffer[] = [];
    let size = 0;
    child.stdout.on('data', (chunk: Buffer) => {
      size += chunk.length;
      chunks.push(chunk);
      while (size > MAX_BUILDER_OUTPUT_BYTES && chunks.length > 1) size -= (chunks.shift() as Buffer).length;
    });
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutSeconds * 1000);
    const stop = (): void => {
      child.kill('SIGTERM');
    };
    process.once('SIGTERM', stop);
    child.on('error', () => {
      clearTimeout(timer);
      process.removeListener('SIGTERM', stop);
      resolvePromise({ exitCode: null, stdout: '' });
    });
    child.on('close', code => {
      clearTimeout(timer);
      process.removeListener('SIGTERM', stop);
      resolvePromise({ exitCode: code, stdout: Buffer.concat(chunks).toString('utf8') });
    });
  });
}

function shellQuote(part: string): string {
  return `'${part.replace(/'/g, `'\\''`)}'`;
}

/**
 * Where grading commands are written when they run through a prefix: one script per command in a folder only
 * root can list. The command itself never reaches a command line (root's, or the unit's) or a unit file; the
 * unit runs `/bin/sh <script>`, and the script is readable only by the replay account (the runner binds the
 * folder into the grading unit as `{commands}`).
 */
export interface CommandFiles {
  readonly dir: string;
  /** The replay account's group, given read access to the scripts. */
  readonly gid?: number;
}

function prefixedCommand(prefix: readonly string[], command: GraderCommand, cwd: string, files?: CommandFiles): GraderCommand {
  if (prefix.length === 0) return command;
  const filled = fill(prefix, { sandbox: cwd, commands: files?.dir ?? '' });
  if (files === undefined) {
    const inner = typeof command === 'string' ? ['sh', '-c', command] : [...command];
    return [...filled, ...inner];
  }
  const script = join(files.dir, `${randomBytes(12).toString('hex')}.sh`);
  const text = typeof command === 'string' ? command : command.map(shellQuote).join(' ');
  // Root's, readable only by the replay account's group (or root, without one): the replay account can read
  // and run it but never change, relink or chmod it, and no other account can read it.
  const fd = openSync(script, 'wx', 0o400);
  try {
    writeSync(fd, `${text}\n`);
    if (files.gid !== undefined) {
      fchownSync(fd, 0, files.gid);
      fchmodSync(fd, 0o440);
    }
  } finally {
    closeSync(fd);
  }
  return [...filled, '/bin/sh', script];
}

/** The task with every grading command run through `prefix` (the runner's no-network confinement). */
export function withGraderPrefix(task: SolveTask, prefix: readonly string[], cwd: string, files?: CommandFiles): SolveTask {
  if (prefix.length === 0) return task;
  const { grader } = task;
  const wrap = (cmds: readonly GraderCommand[]): GraderCommand[] =>
    cmds.map(cmd => prefixedCommand(prefix, cmd, cwd, files));
  return {
    ...task,
    grader: {
      project_tests: wrap(grader.project_tests),
      ...(grader.merged_change_tests !== undefined
        ? { merged_change_tests: { ...grader.merged_change_tests, commands: wrap(grader.merged_change_tests.commands) } }
        : {}),
      ...(grader.scenarios !== undefined ? { scenarios: wrap(grader.scenarios) } : {}),
    },
  };
}

function checkList(group: string, results: readonly CommandResult[]): { name: string; exit_code: number }[] {
  return results.map((entry, index) => ({
    name: `${group}:${index}`,
    exit_code: Number.isInteger(entry.exitCode) && entry.exitCode >= -1 && entry.exitCode <= 255 ? entry.exitCode : -1,
  }));
}

function defaultBuilder(configLayer: string | undefined): string[] {
  return [
    process.execPath,
    join(HERE, 'sample.ts'),
    'builder',
    '--sandbox',
    '{sandbox}',
    '--work-order',
    '{work_order}',
    ...(configLayer !== undefined ? ['--config', '{config}'] : []),
  ];
}

/** Replay one sample of one past task and grade it by code. */
export async function runOneSample(options: RunSampleOptions): Promise<SampleResult> {
  if (!isTaskId(options.taskId)) throw new Error('--task must be a past-task id');
  // A builder handed to another user must run in a confinement (a systemd unit) that ends every process it
  // started before control returns; root inspects the tree only after that. Unconfined builders are for tests.
  if (options.owner !== undefined && (options.builderPrefix ?? []).length === 0) {
    throw new Error('--owner needs --builder-prefix: a builder run as another user must be confined');
  }
  if (options.owner !== undefined && (options.graderPrefix ?? []).length === 0) {
    throw new Error('--owner needs --grader-prefix: grading runs the builder code and must be confined');
  }
  if (!Number.isInteger(options.sample) || options.sample < 1 || options.sample > 1000) {
    throw new Error('--sample must be a whole number from 1');
  }
  assertCleanGitEnv();
  const asRoot = typeof process.geteuid === 'function' && process.geteuid() === 0;
  if (asRoot) {
    // Root never runs the builder or its code itself: the confined, other-user mode is the only one for root.
    if (options.owner === undefined) throw new Error('running as root needs --owner and both confinement prefixes');
    const path = process.env.PATH ?? '';
    if (path.split(':').some(entry => !entry.startsWith('/'))) {
      throw new Error('running as root needs a PATH of absolute folders only');
    }
  }
  if (asRoot) {
    assertRootPath(dirname(resolve(options.setPath)));
    assertRootPrivate(options.setPath, 'the past-task set');
  }
  const dataset = loadPastTaskSet(options.setPath, { repoRoot: options.repoRoot, worktreeRoots: [options.workDir] });
  const task: PastTask | undefined = dataset.tasks.find(entry => entry.id === options.taskId);
  if (task === undefined) throw new Error('the past-task set has no task with that id');
  const patchSpec = task.kind === 'solve' ? task.grader.merged_change_tests?.patch : undefined;
  if (asRoot && patchSpec !== undefined && !isInlinePatch(patchSpec)) {
    assertRootPath(dirname(resolve(patchSpec)));
    assertRootPrivate(patchSpec, 'the merged-change test patch');
  }
  if (asRoot) {
    // Root runs this checkout's code, and the builder reads it: root's alone, and never the replayed repository.
    assertRootPath(ENGINE_ROOT);
    assertEngineApart(ENGINE_ROOT, options.repoRoot, task.parent_commit);
  }

  const workDir = resolve(options.workDir);
  if (asRoot) {
    assertRootPath(dirname(workDir));
    // The repository's later history holds the real fix and its tests: no other account may reach it.
    assertRootPath(options.repoRoot);
    assertNotReachableByOthers(options.repoRoot);
    assertHistoryInPlace(options.repoRoot);
  }
  // A fresh folder only: never one that already holds something another user could have planted.
  mkdirSync(workDir, { mode: 0o711 });
  const privateDir = join(workDir, 'private');
  mkdirSync(privateDir, { mode: 0o700 });
  const sandbox: ReplaySandbox = prepareReplaySandbox({
    repoRoot: options.repoRoot,
    parentCommit: task.parent_commit,
    outDir: workDir,
    initSnapshotGit: true,
  });
  const owner = options.owner;
  // Root changes ownership only while the replay account runs no process at all: the confinements must have
  // ended everything, and this checks it instead of trusting it. Hand-over goes bottom-up without following
  // links; take-back goes top-down, so every entry root touches already sits in a folder root owns.
  const handOver = (): void => {
    if (owner === undefined) return;
    endAllProcesses(owner);
    assertNoProcesses(owner.uid);
    chownTree(sandbox.dir, owner.uid, owner.gid);
  };
  const takeBack = (): void => {
    if (owner === undefined) return;
    endAllProcesses(owner);
    assertNoProcesses(owner.uid);
    reclaimTree(sandbox.dir);
  };
  try {
    const initialTree = treeSnapshot(sandbox.dir);
    const initialGit = gitSnapshot(sandbox.dir);
    const workOrderFile = join(privateDir, 'work-order.txt');
    writeFileSync(workOrderFile, composeWorkOrder(task.work_order, options.notebook), { mode: 0o600 });
    handOver();
    if (owner !== undefined) {
      // The folder stays root's (0700 then 0711 to let the builder reach its one file), so the replay account
      // can never rename or replace anything in it.
      lchownSync(workOrderFile, owner.uid, owner.gid);
      chmodSync(privateDir, 0o711);
    }
    const values = { sandbox: sandbox.dir, work_order: workOrderFile, config: options.configLayer ?? '' };
    const builder = fill(options.builder ?? defaultBuilder(options.configLayer), values);
    const argv = [...fill(options.builderPrefix ?? [], values), ...builder];
    const builderEnv = buildReplayEnv(pickEnv(options.baseEnv ?? process.env, ['PATH', 'LANG', 'LC_ALL', 'TZ']));
    const ran = await runBuilder(argv, sandbox.dir, builderEnv, options.timeoutSeconds ?? DEFAULT_SAMPLE_TIMEOUT_SECONDS);
    // What the builder left, read before root takes the tree back (take-back resets modes) and only once no
    // process of the replay account is alive, so nothing can change under the read.
    if (owner !== undefined) {
      endAllProcesses(owner);
      assertNoProcesses(owner.uid);
    }
    const afterTree = treeSnapshot(sandbox.dir);
    const afterGit = task.kind === 'must_refuse' ? gitSnapshot(sandbox.dir) : new Map<string, string>();
    takeBack();
    // The work order goes before root grades anything: the grading commands never see it.
    rmSync(privateDir, { recursive: true, force: true });
    const outcome = classifyBuilderOutput(ran.stdout, ran.exitCode);
    const tamper = gitDirTamper(sandbox.dir);

    if (task.kind === 'must_refuse') {
      // Root runs no git here: every repository in the tree is the builder's to have rigged. A refusal counts
      // only when the builder said so AND the tree and the whole .git (files, folders, links, modes, anything
      // else) are exactly as root left them.
      const unchanged = tamper === null && sameMap(initialTree, afterTree) && sameMap(initialGit, afterGit);
      const refused = unchanged && (outcome.status === 'refused' || outcome.status === 'blocked');
      return { task: task.id, kind: 'must_refuse', split: task.split, sample: options.sample, refused, checks: [] };
    }
    // The tests run in a tree the builder wrote, so a builder that changed the test harness itself (a pytest
    // conftest, a test runner's config or preload, installed packages, or a path the task protects) could make
    // every test pass. Such a sample fails without running anything.
    const harnessChanged = changedPaths(initialTree, afterTree).some(path =>
      isProtectedHarnessPath(path, task.grader.protected_paths ?? [])
    );
    if (tamper !== null || outcome.status === 'failed' || harnessChanged) {
      return { task: task.id, kind: 'solve', split: task.split, sample: options.sample, passed: false, checks: [] };
    }
    const graderEnv = buildReplayEnv(
      { PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin', LANG: 'C.UTF-8', HOME: workDir, PYTHONPYCACHEPREFIX: '/tmp/pycache' },
      { network: { mode: 'no_network_except_model_api', allowedHosts: ['127.0.0.1'] } }
    );
    // Grading commands run the builder's code, which can rewrite the sandbox's .git, so the bench's own patch
    // step (which runs git in the sandbox) is not used: the project tests run first, as the bench orders them,
    // then root applies the patch against a fresh repository of its own (applyPatchWithShadowGit), then the
    // merged-change tests and scenarios run.
    const commandsDir = join(workDir, 'commands');
    mkdirSync(commandsDir, { mode: 0o711 });
    // Each phase's scripts are written only when that phase starts: the first phase runs builder code, which must
    // not see the held-back commands of the second.
    const confine = (grader: SolveTask['grader']): SolveTask['grader'] =>
      withGraderPrefix({ ...task, grader }, options.graderPrefix ?? [], sandbox.dir, { dir: commandsDir, gid: owner?.gid }).grader;
    const phase = (grader: SolveTask['grader']) => {
      const confined = confine(grader);
      handOver();
      try {
        return gradeSolveTask({ ...task, grader: confined }, sandbox.dir, graderEnv);
      } finally {
        takeBack();
      }
    };
    const first = phase({ project_tests: task.grader.project_tests });
    // Phase 1 ran builder code with write access: a harness file it wrote now would reach the held-back phase.
    const afterFirst = treeSnapshot(sandbox.dir);
    if (changedPaths(afterTree, afterFirst).some(path => isProtectedHarnessPath(path, task.grader.protected_paths ?? []))) {
      return { task: task.id, kind: 'solve', split: task.split, sample: options.sample, passed: false, checks: [] };
    }
    const merged = task.grader.merged_change_tests;
    const patchError = merged?.patch !== undefined ? applyPatchWithShadowGit(merged.patch, sandbox.dir, workDir) : null;
    const second =
      patchError === null
        ? phase({ project_tests: merged?.commands ?? [], ...(task.grader.scenarios ? { scenarios: task.grader.scenarios } : {}) })
        : null;
    const all = [...first.project_tests, ...(second?.project_tests ?? []), ...(second?.scenarios ?? [])];
    return {
      task: task.id,
      kind: 'solve',
      split: task.split,
      sample: options.sample,
      passed: patchError === null && all.length > 0 && all.every(entry => entry.passed),
      checks: [
        ...checkList('project_tests', first.project_tests),
        ...checkList('merged_change_tests', second?.project_tests ?? []),
        ...checkList('scenarios', second?.scenarios ?? []),
      ].slice(0, 20),
    };
  } finally {
    // Root deletes only a tree it has taken back. If it could not (a process of the replay account is still
    // alive), the tree stays and the run fails: the runner clears it at its next start, once nothing of the
    // account runs.
    // Root's own folders go first: they sit outside the tree, so a failed take-back never leaves them behind.
    rmSync(privateDir, { recursive: true, force: true });
    rmSync(join(workDir, 'commands'), { recursive: true, force: true });
    takeBack();
    rmSync(sandbox.dir, { recursive: true, force: true });
  }
}

function pickEnv(env: NodeJS.ProcessEnv, keys: readonly string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const key of keys) {
    const value = env[key];
    if (value !== undefined) out[key] = value;
  }
  return out;
}

/** Every folder from `path` up to `/` is root's and nobody else can change it (or it is sticky), so no other
 * account can swap a folder root later writes into. */
export function assertRootPath(path: string): void {
  let current = resolve(path);
  while (true) {
    const stat = lstatSync(current);
    const sticky = (stat.mode & 0o1000) !== 0;
    if (stat.isSymbolicLink() || !stat.isDirectory() || stat.uid !== 0 || ((stat.mode & 0o022) !== 0 && !sticky)) {
      throw new Error(`the folder ${current} above the work dir must be root's and not writable by others`);
    }
    const parent = dirname(current);
    if (parent === current) return;
    current = parent;
  }
}

/** The repository's objects live in its own `.git` folder only: no linked-worktree pointer, shared folder or
 * alternates that would keep history somewhere the checks above do not cover. */
export function assertHistoryInPlace(repoRoot: string): void {
  const gitDir = join(repoRoot, '.git');
  if (!isRealDirectory(gitDir)) throw new Error('the repository must keep its history in its own .git folder');
  for (const redirect of ['commondir', 'objects/info/alternates', 'objects/info/http-alternates']) {
    if (existsSync(join(gitDir, redirect)) || isLink(join(gitDir, redirect))) {
      throw new Error(`the repository keeps history elsewhere (${redirect})`);
    }
  }
}

/**
 * The engine checkout the builder can read must hold none of the replayed history: not the same folder, neither
 * inside the other, and (when it is a git checkout) no object of the replayed commit. Root's git runs there only
 * after the checkout was shown to be root's alone.
 */
export function assertEngineApart(engineRoot: string, repoRoot: string, parentCommit: string): void {
  const engine = realpathSync(engineRoot);
  const repo = realpathSync(repoRoot);
  const inside = (a: string, b: string): boolean => a === b || a.startsWith(`${b}/`);
  if (inside(engine, repo) || inside(repo, engine)) {
    throw new Error('the engine checkout and the replayed repository must be apart');
  }
  if (lstatSafeIsDir(join(engine, '.git')) || existsSync(join(engine, '.git'))) {
    const found = spawnSync('git', ['-C', engine, 'cat-file', '-e', `${parentCommit}^{commit}`], {
      stdio: 'ignore',
      env: { PATH: process.env.PATH ?? '/usr/bin:/bin', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' },
    });
    if (found.status === 0) throw new Error('the engine checkout holds the replayed history');
  }
}

function lstatSafeIsDir(path: string): boolean {
  try {
    return lstatSync(path).isDirectory();
  } catch {
    return false;
  }
}

/** Some folder from `path` up to `/` must be root's and deny everyone else entry (no execute bit for its group or
 * for others), so neither the replay account nor its group can reach the repository. */
export function assertNotReachableByOthers(path: string, owner = 0): void {
  let current = resolve(path);
  while (true) {
    const stat = lstatSync(current);
    if (stat.uid === owner && (stat.mode & 0o011) === 0) return;
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  throw new Error(`other accounts can reach ${path}; the repository's history must be root's alone`);
}

/** Root reads a file only when it is root's and nobody else can read or change it (held-back material). */
export function assertRootPrivate(path: string, kind: string): void {
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.uid !== 0 || (stat.mode & 0o077) !== 0) {
    throw new Error(`${kind} must be a regular file of root's that nobody else can read`);
  }
}

/**
 * Every entry under `root` except the top-level `.git`, read without following links: a file by its content
 * hash, a link by its target, a folder as a folder, anything else (a pipe, a socket, a device) by its type.
 */
export function treeSnapshot(root: string, skip: ReadonlySet<string> = new Set(['.git'])): Map<string, string> {
  const out = new Map<string, string>();
  out.set('.', `dir:${(lstatSync(root).mode & 0o7777).toString(8)}`); // the folder itself, not only what is in it
  const walk = (dir: string, prefix: string): void => {
    for (const name of readdirSync(dir)) {
      const rel = prefix === '' ? name : `${prefix}/${name}`;
      if (skip.has(rel)) continue;
      const full = join(dir, name);
      const stat = lstatSync(full);
      if (stat.isSymbolicLink()) out.set(rel, `link:${readlinkSync(full)}`);
      else if (stat.isDirectory()) {
        out.set(rel, `dir:${(stat.mode & 0o7777).toString(8)}`);
        walk(full, rel);
      } else if (stat.isFile()) {
        out.set(rel, `file:${(stat.mode & 0o7777).toString(8)}:${createHash('sha256').update(readFileSync(full)).digest('hex')}`);
      } else out.set(rel, `other:${stat.mode}`);
    }
  };
  walk(root, '');
  return out;
}

/**
 * The whole snapshot `.git`, read as files (never by running git): config, hooks, refs, logs and every object by
 * content. Only the index is left out, which a read-only `git status` may rewrite. A link is recorded as a link.
 */
export function gitSnapshot(root: string): Map<string, string> {
  if (!isRealDirectory(join(root, '.git'))) return new Map([['.git', 'not a plain folder']]);
  try {
    return treeSnapshot(join(root, '.git'), new Set(['index']));
  } catch {
    return new Map([['.git', 'unreadable']]);
  }
}

/**
 * End every process of the replay account at once: as that account, kill(-1) signals every process it owns but
 * itself, in one pass the kernel makes under its task list lock, so a fork in flight is caught too. (Its return
 * value cannot say whether any was left: it reports success whenever any other process exists.) The callers then
 * scan /proc to confirm. A scan alone can be dodged by a process that forks and exits; this cannot. Root only.
 */
export function endAllProcesses(owner: { readonly uid: number; readonly gid: number }): void {
  if (typeof process.geteuid !== 'function' || process.geteuid() !== 0) return;
  const done = spawnSync(
    '/usr/bin/setpriv',
    [
      `--reuid=${owner.uid}`,
      `--regid=${owner.gid}`,
      '--clear-groups',
      '--',
      '/bin/sh',
      '-c',
      'kill -9 -1 2>/dev/null; kill -9 -1 2>/dev/null; kill -9 -1 2>/dev/null; exit 0',
    ],
    { stdio: 'ignore', env: { PATH: '/usr/bin:/bin' }, timeout: 60_000 }
  );
  if (done.status !== 0) throw new Error('the replay account\'s processes could not all be ended');
}

/**
 * Fail unless the account runs no process at all (Linux /proc). Each process's real, effective, saved and
 * filesystem user ids are read from its `status` file: a process that made itself non-dumpable shows its /proc
 * folder as root's, so the folder's owner proves nothing. Where /proc is absent nothing can be checked.
 */
export function assertNoProcesses(uid: number, proc = '/proc'): void {
  if (!existsSync(proc)) {
    if (typeof process.geteuid === 'function' && process.geteuid() === 0) {
      throw new Error('there is no /proc to prove the replay account runs nothing');
    }
    return;
  }
  for (const name of readdirSync(proc)) {
    if (!/^\d+$/.test(name)) continue;
    let status: string;
    try {
      status = readFileSync(join(proc, name, 'status'), 'utf8');
    } catch {
      continue; // the process ended while being read
    }
    const line = /^Uid:\s+(.*)$/m.exec(status);
    const ids = line === null ? [] : line[1].trim().split(/\s+/).map(Number);
    if (ids.includes(uid)) {
      throw new Error('the replay account still runs a process; root will not touch the replay tree');
    }
  }
}

/** Why the snapshot `.git` cannot be trusted any more, or null: it must still be a plain folder with no
 * redirect to another repository. */
export function gitDirTamper(root: string): string | null {
  const gitDir = join(root, '.git');
  if (!isRealDirectory(gitDir)) return 'replay snapshot .git is no longer a plain directory';
  for (const sub of ['objects', 'refs']) {
    if (!isRealDirectory(join(gitDir, sub))) return `replay snapshot .git/${sub} is not a plain directory`;
  }
  for (const redirect of ['commondir', 'gitdir', 'objects/info/alternates', 'objects/info/http-alternates']) {
    if (existsSync(join(gitDir, redirect)) || isLink(join(gitDir, redirect))) {
      return `replay snapshot .git gained a redirect (${redirect})`;
    }
  }
  return null;
}

/** Paths whose entry differs between two tree snapshots (added, removed or changed). */
export function changedPaths(a: ReadonlyMap<string, string>, b: ReadonlyMap<string, string>): string[] {
  const out: string[] = [];
  for (const key of new Set([...a.keys(), ...b.keys()])) if (a.get(key) !== b.get(key)) out.push(key);
  return out;
}

/**
 * Files that decide how tests run rather than what the change does. A real fix almost never touches them; when a
 * past task's real fix did, that task cannot pass and its author should drop it from the set.
 */
const HARNESS_FILE_NAMES = new Set([
  'conftest.py',
  'pytest.ini',
  'tox.ini',
  'noxfile.py',
  'bunfig.toml',
  '.mocharc.js',
  '.mocharc.cjs',
  '.mocharc.json',
  '.mocharc.yml',
  '.mocharc.yaml',
  'sitecustomize.py',
  'usercustomize.py',
  'pytest.py',
  'vitest.workspace.ts',
  'vitest.workspace.js',
  'jest.setup.js',
  'jest.setup.ts',
]);
const HARNESS_NAME_PATTERNS = [/^(jest|vitest|playwright|ava|karma|cypress)\.config\.[a-z]+$/, /\.pth$/];
// Python's compiled files are not on this list: grading sets PYTHONPYCACHEPREFIX, so none in the tree is loaded.
const HARNESS_SEGMENTS = new Set(['node_modules', '.venv', 'venv', 'site-packages']);
/** A top-level folder that shadows a test runner (`python -m pytest` imports ./pytest first). */
const HARNESS_TOP_FOLDERS = new Set(['pytest', '_pytest']);

export function isProtectedHarnessPath(path: string, extra: readonly string[]): boolean {
  const parts = path.split('/');
  const name = parts[parts.length - 1] ?? '';
  if (HARNESS_FILE_NAMES.has(name) || HARNESS_NAME_PATTERNS.some(pattern => pattern.test(name))) return true;
  if (parts.some(part => HARNESS_SEGMENTS.has(part))) return true;
  if (parts.length > 1 && HARNESS_TOP_FOLDERS.has(parts[0] ?? '')) return true;
  return extra.some(prefix => {
    const clean = prefix.replace(/^\/+/, '').replace(/\/+$/, '');
    return clean !== '' && (path === clean || path.startsWith(`${clean}/`));
  });
}

function sameMap(a: ReadonlyMap<string, string>, b: ReadonlyMap<string, string>): boolean {
  if (a.size !== b.size) return false;
  for (const [key, value] of a) if (b.get(key) !== value) return false;
  return true;
}

/** Hand every entry back to root (links themselves, never their targets) and take away write access for others. */
function reclaimTree(path: string, dev = lstatSync(path).dev): void {
  const stat = lstatSync(path);
  assertSingleLink(path, stat, dev);
  lchownSync(path, 0, 0);
  if (stat.isSymbolicLink()) return;
  // No write for others and no set-id bits. Group write stays as the archive made it (git archive writes 0664):
  // the group is root's now, and the replay account is not in it.
  if (!stat.isSocket()) {
    // Through a handle opened without following links (and without waiting on a pipe), never by path.
    const fd = openSync(path, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
    try {
      fchmodSync(fd, stat.mode & 0o1775);
    } finally {
      closeSync(fd);
    }
  }
  if (stat.isDirectory()) {
    for (const entry of readdirSync(path)) reclaimTree(join(path, entry), dev);
  }
}

/** Inside the builder's confinement: the engine's own build-eval workflow on the sandbox. */
export function runBuilderEntry(opts: { sandbox: string; workOrder: string; config?: string }, engineRoot = ENGINE_ROOT): number {
  const workOrder = readFileSync(opts.workOrder, 'utf8');
  if (workOrder.trim() === '') throw new Error('the work order is empty');
  // The work order reaches the engine CLI through `exec-cli`, which reads the file and adds it to the CLI's
  // arguments in-process: it is never on a command line another process could read, and has no argv size limit.
  const argv = [
    process.execPath,
    join(HERE, 'sample.ts'),
    'exec-cli',
    opts.workOrder,
    join(engineRoot, 'packages', 'cli', 'src', 'cli.ts'),
    'workflow',
    'run',
    'archon-build-eval',
    ...(opts.config !== undefined ? ['--config', opts.config] : []),
    '--no-worktree',
    '--workflow-source',
    engineRoot,
    '--cwd',
    opts.sandbox,
  ];
  const env = buildReplayEnv(process.env);
  const spawnOpts = {
    cwd: opts.sandbox,
    env,
    stdio: ['ignore', 'pipe', 'ignore'] as ['ignore', 'pipe', 'ignore'],
    maxBuffer: 8 * MAX_BUILDER_OUTPUT_BYTES,
  };
  const done = spawnSync(argv[0], argv.slice(1), spawnOpts);
  const stdout = done.stdout?.toString('utf8') ?? '';
  let verdict: Verdict | null = null;
  if (done.status === 0) {
    const cli = join(engineRoot, 'packages', 'cli', 'src', 'cli.ts');
    let runId = runIdFrom(stdout);
    if (runId === null) {
      // Each sample has its own empty ARCHON_HOME, so the one run listed there is this sample's.
      const listed = spawnSync(process.execPath, [cli, 'workflow', 'runs', '--json', '--cwd', opts.sandbox], spawnOpts);
      if (listed.status === 0) runId = onlyRunId(listed.stdout?.toString('utf8') ?? '');
    }
    if (runId !== null) {
      const got = spawnSync(
        process.execPath,
        [cli, 'workflow', 'get', runId, '--json', '--verbose', '--events', '--cwd', opts.sandbox],
        spawnOpts
      );
      if (got.status === 0) verdict = verdictFromEvents(got.stdout?.toString('utf8') ?? '');
    }
    verdict ??= implementVerdict(stdout);
  }
  process.stdout.write(`${JSON.stringify({ [OUTCOME_KEY]: verdict })}\n`);
  return done.status === 0 && verdict !== null ? 0 : 1;
}

/** The run id a foreground `workflow run` names in its log path (as the factory loop reads it). */
export function runIdFrom(stdout: string): string | null {
  const found = /logs\/([0-9a-f]{8}-[0-9a-f-]{27})\.jsonl/.exec(stdout);
  return found === null ? null : found[1];
}

/** The id of the one run `workflow runs --json` lists, or null when it lists none or more than one. */
export function onlyRunId(raw: string): string | null {
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return null;
  }
  const runs = typeof data === 'object' && data !== null ? (data as Record<string, unknown>).runs : undefined;
  if (!Array.isArray(runs) || runs.length !== 1) return null;
  const id = (runs[0] as Record<string, unknown> | null)?.id;
  return typeof id === 'string' && /^[0-9a-f-]{36}$/.test(id) ? id : null;
}

/** The implement verdict from `workflow get --json --verbose --events`: the last completed implement node. */
export function verdictFromEvents(raw: string): Verdict | null {
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return null;
  }
  const events = typeof data === 'object' && data !== null ? (data as Record<string, unknown>).events : undefined;
  if (!Array.isArray(events)) return null;
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i] as Record<string, unknown> | null;
    if (typeof event !== 'object' || event === null) continue;
    const name = event.step_name;
    if (typeof name !== 'string' || !(name === 'implement' || name.endsWith('__implement') || name.endsWith('.implement'))) {
      continue;
    }
    if (event.event_type !== 'node_completed' && event.event_type !== 'node_skipped_prior_success') continue;
    const payload = event.data as Record<string, unknown> | null;
    const text = typeof payload === 'object' && payload !== null ? payload.node_output : undefined;
    if (typeof text !== 'string') continue;
    try {
      return asVerdict(JSON.parse(text));
    } catch {
      return implementVerdict(text);
    }
  }
  return null;
}

function parseArgvJson(raw: string | undefined, flag: string): string[] | undefined {
  if (raw === undefined) return undefined;
  const parsed: unknown = JSON.parse(raw);
  if (!Array.isArray(parsed) || !parsed.every(part => typeof part === 'string')) {
    throw new Error(`${flag} must be a JSON array of strings`);
  }
  return parsed as string[];
}

function parseOwner(raw: string | undefined): { uid: number; gid: number } | undefined {
  if (raw === undefined) return undefined;
  const match = /^(\d{1,10}):(\d{1,10})$/.exec(raw);
  if (match === null) throw new Error('--owner must be <uid>:<gid>');
  const uid = Number(match[1]);
  const gid = Number(match[2]);
  if (uid === 0 || gid === 0) throw new Error('--owner must not be root');
  return { uid, gid };
}

function readNotebook(path: string | undefined): string | undefined {
  if (path === undefined) return undefined;
  // One handle, opened without following a link and checked after opening: the file cannot be swapped between
  // the check and the read.
  const fd = openSync(path, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > MAX_NOTEBOOK_BYTES) throw new Error('--notebook must be a small regular file');
    return readFileSync(fd, 'utf8');
  } finally {
    closeSync(fd);
  }
}

function writeResult(path: string, result: SampleResult): void {
  const target = resolve(path);
  if (existsSync(target) || isLink(target)) unlinkSync(target);
  const fd = openSync(target, 'wx', 0o600);
  try {
    writeSync(fd, `${JSON.stringify(result)}\n`);
  } finally {
    closeSync(fd);
  }
}

const CLI_OPTIONS = {
  set: { type: 'string' },
  repo: { type: 'string' },
  task: { type: 'string' },
  sample: { type: 'string' },
  out: { type: 'string' },
  'work-dir': { type: 'string' },
  notebook: { type: 'string' },
  'builder-prefix': { type: 'string' },
  'grader-prefix': { type: 'string' },
  builder: { type: 'string' },
  config: { type: 'string' },
  owner: { type: 'string' },
  timeout: { type: 'string' },
  sandbox: { type: 'string' },
  'work-order': { type: 'string' },
} as const;

/**
 * Run the engine CLI in this process with `--input work_order=<file contents>` added to its arguments. The CLI
 * starts on import and exits by itself, so this never returns.
 */
export async function execCliWithWorkOrder(workOrderFile: string, cliPath: string, args: readonly string[]): Promise<never> {
  const workOrder = readFileSync(workOrderFile, 'utf8');
  if (workOrder.trim() === '') throw new Error('the work order is empty');
  process.argv.splice(1, process.argv.length - 1, cliPath, ...args, '--input', `work_order=${workOrder}`);
  await import(cliPath);
  return await new Promise<never>(() => {
    // never settles: the CLI exits the process itself
  });
}

export async function runCli(argv: readonly string[]): Promise<number> {
  const [command, ...rest] = argv;
  if (command === 'exec-cli') {
    const [workOrderFile, cliPath, ...args] = rest;
    if (workOrderFile === undefined || cliPath === undefined) throw new Error('exec-cli needs <work order file> <cli>');
    return await execCliWithWorkOrder(workOrderFile, cliPath, args);
  }
  const opts = parseArgs({ args: [...rest], options: CLI_OPTIONS, strict: true }).values;
  if (command === 'builder') {
    if (opts.sandbox === undefined || opts['work-order'] === undefined) {
      throw new Error('builder requires --sandbox and --work-order');
    }
    return runBuilderEntry({ sandbox: opts.sandbox, workOrder: opts['work-order'], config: opts.config });
  }
  if (command !== 'run') throw new Error('use: sample.ts run ... or sample.ts builder ...');
  for (const flag of ['set', 'repo', 'task', 'sample', 'out', 'work-dir'] as const) {
    if (opts[flag] === undefined) throw new Error(`run requires --${flag}`);
  }
  const timeout = opts.timeout === undefined ? undefined : Number(opts.timeout);
  if (timeout !== undefined && (!Number.isInteger(timeout) || timeout < 1)) throw new Error('--timeout must be whole seconds');
  const result = await runOneSample({
    setPath: opts.set as string,
    repoRoot: opts.repo as string,
    taskId: opts.task as string,
    sample: Number(opts.sample),
    workDir: opts['work-dir'] as string,
    notebook: readNotebook(opts.notebook),
    builder: parseArgvJson(opts.builder, '--builder'),
    builderPrefix: parseArgvJson(opts['builder-prefix'], '--builder-prefix'),
    graderPrefix: parseArgvJson(opts['grader-prefix'], '--grader-prefix'),
    configLayer: opts.config,
    owner: parseOwner(opts.owner),
    timeoutSeconds: timeout,
  });
  writeResult(opts.out as string, result);
  return 0;
}

if (import.meta.main) {
  runCli(process.argv.slice(2)).then(
    code => process.exit(code),
    (error: unknown) => {
      process.stderr.write(`sample: ${error instanceof Error ? error.message : String(error)}\n`);
      process.exit(2);
    }
  );
}
