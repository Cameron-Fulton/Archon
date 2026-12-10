/**
 * Our SDLC pack, kept as this fork's own project copy.
 *
 * Upstream deprecated its bundled `sdlc` pack (coleam00/Archon #6792) and points teams that
 * keep the old workflow set to `archon plugin copy`, which puts the kept copy at the project's
 * `.archon/workflows/sdlc/`. That is where ours lives, and the SearchActions factory reads it
 * there: its `consumer.py` (`source_directory`) and `past_task_runner.py` name that path, and it
 * launches every run with `--workflow-source <this checkout>`, so the engine reads the pack as
 * project workflows.
 *
 * Because this repository is also a fork of upstream, a merge from upstream would otherwise
 * replace our pack with upstream's, or delete the files of it we never edited once upstream
 * removes its pack. Two guards stop that:
 *
 * - `bun run scripts/our-sdlc-pack.ts restore <ref>` puts every path in `OWNED_PATHS` back to
 *   exactly what `<ref>` (our pre-merge commit) holds, removing files upstream added there.
 *   Run it after `git merge upstream/dev`, before resolving anything else.
 * - `our-sdlc-pack.test.ts` fails when a workflow the factory starts is missing, defined twice,
 *   marked deprecated, or shadowed by a same-named workflow elsewhere in `.archon/workflows/`.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

export const PACK_ROOT = '.archon/workflows/sdlc';

/** Paths that are ours alone: an upstream merge never changes them. */
export const OWNED_PATHS = [
  PACK_ROOT,
  // The pack's own tests.
  '.archon/scripts/__tests__',
  // The review bench's work orders and patches, read by archon-review-eval.
  '.archon/sdlc/eval',
  // Root tests of the pack's own modules and bundle.
  'scripts/sdlc-bundle-conformance.test.ts',
  'scripts/sdlc-forge-conformance.test.ts',
  'scripts/sdlc-forge-delivery.test.ts',
  'scripts/sdlc-output-conformance.test.ts',
  'scripts/sdlc-policy.test.ts',
  'scripts/sdlc-report.test.ts',
] as const;

/**
 * Upstream files that must not exist beside our pack: upstream's settings for its own pack,
 * which name settings our pack does not declare, so every run of ours would be refused.
 */
export const ABSENT_PATHS = ['.archon/packs/sdlc.yaml'] as const;

/** Every workflow the pack held when it became ours (fork dev 951706697). None may go missing. */
export const REQUIRED_WORKFLOWS = [
  'archon-attention',
  'archon-build-eval',
  'archon-build-queue',
  'archon-checker-eval',
  'archon-deliver',
  'archon-deliver-block',
  'archon-discoveries',
  'archon-forge-check',
  'archon-implement',
  'archon-intake',
  'archon-investigate',
  'archon-merge-queue',
  'archon-metrics-prs',
  'archon-metrics-test-value',
  'archon-metrics-test-value-calibrate',
  'archon-metrics-test-value-judge',
  'archon-plan',
  'archon-plan-block',
  'archon-pr',
  'archon-review',
  'archon-review-block',
  'archon-review-eval',
  'archon-review-eval-judge',
  'archon-ship',
  'archon-ship-block',
  'archon-simplify',
  'archon-step-checks',
  'archon-triage',
  'archon-triage-block',
  'archon-upkeep',
  'archon-validate',
  'archon-worktree-cleanup',
] as const;

/** Files outside the YAML that the factory names by path. */
export const REQUIRED_FILES = [`${PACK_ROOT}/build-eval/scripts/sample.ts`] as const;

/** The same `name:` rule the factory's consumer.py uses to index the pack. */
const NAME_LINE = /^name:\s*['"]?([a-z][a-z0-9-]*)['"]?\s*$/m;

function yamlFiles(directory: string): string[] {
  if (!existsSync(directory)) return [];
  const found: string[] = [];
  for (const entry of readdirSync(directory)) {
    const path = join(directory, entry);
    if (statSync(path).isDirectory()) found.push(...yamlFiles(path));
    else if (entry.endsWith('.yaml') || entry.endsWith('.yml')) found.push(path);
  }
  return found;
}

function workflowName(path: string): string | undefined {
  return NAME_LINE.exec(readFileSync(path, 'utf8'))?.[1];
}

const repoPath = (root: string, file: string): string => relative(root, file).replaceAll('\\', '/');

/** The pack's workflows by name, and each name defined more than once. */
function packWorkflows(root: string, problems: string[]): Map<string, string> {
  const inPack = new Map<string, string>();
  for (const file of yamlFiles(join(root, PACK_ROOT))) {
    const name = workflowName(file);
    if (name === undefined) continue;
    const where = repoPath(root, file);
    const earlier = inPack.get(name);
    if (earlier !== undefined) problems.push(`${name} is defined twice: ${earlier} and ${where}`);
    else inPack.set(name, where);
  }
  return inPack;
}

/** Same-named workflows elsewhere under `.archon/workflows`, which would shadow the pack's. */
function shadows(root: string, inPack: ReadonlyMap<string, string>): string[] {
  return yamlFiles(join(root, '.archon/workflows')).flatMap(file => {
    const where = repoPath(root, file);
    const name = where.startsWith(`${PACK_ROOT}/`) ? undefined : workflowName(file);
    return name !== undefined && inPack.has(name)
      ? [`${where} defines ${name}, which shadows our pack's workflow`]
      : [];
  });
}

function isDeprecated(root: string): boolean {
  const declaration = join(root, PACK_ROOT, '.pack/pack.yaml');
  return existsSync(declaration) && /^deprecated:/m.test(readFileSync(declaration, 'utf8'));
}

/** What is wrong with our pack in the checkout at `root`; empty when nothing is. */
export function checkPack(root: string): string[] {
  const problems: string[] = [];
  const inPack = packWorkflows(root, problems);
  for (const name of REQUIRED_WORKFLOWS) {
    if (!inPack.has(name)) problems.push(`${name} is missing from ${PACK_ROOT}`);
  }
  problems.push(...shadows(root, inPack));
  if (isDeprecated(root)) problems.push(`${PACK_ROOT}/.pack/pack.yaml marks our pack deprecated`);
  for (const path of [...OWNED_PATHS, ...REQUIRED_FILES]) {
    if (!existsSync(join(root, path))) problems.push(`${path} is missing`);
  }
  for (const path of ABSENT_PATHS) {
    if (existsSync(join(root, path))) problems.push(`${path} is upstream's and must not exist`);
  }
  return problems;
}

function git(args: string[], cwd: string): string {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8' });
  if (result.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed: ${result.stderr.trim()}`);
  }
  return result.stdout;
}

const lines = (text: string): string[] => text.split('\n').filter(line => line !== '');

/** Puts every owned path back to exactly what `ref` holds, in the index and the worktree. */
export function restoreOwnedPaths(root: string, ref: string): string[] {
  git(['rev-parse', '--verify', `${ref}^{commit}`], root);
  const changed: string[] = [];
  for (const path of OWNED_PATHS) {
    const kept = new Set(lines(git(['ls-tree', '-r', '--name-only', ref, '--', path], root)));
    const present = lines(git(['ls-files', '--', path], root));
    const extra = [...new Set(present)].filter(file => !kept.has(file));
    if (extra.length > 0) {
      git(['rm', '-q', '-f', '--', ...extra], root);
      changed.push(...extra.map(file => `removed ${file}`));
    }
    if (kept.size > 0) {
      git(['checkout', ref, '--', path], root);
      changed.push(`restored ${path} (${kept.size} files)`);
    }
  }
  for (const path of ABSENT_PATHS) {
    if (lines(git(['ls-files', '--', path], root)).length > 0) {
      git(['rm', '-q', '-f', '--', path], root);
      changed.push(`removed ${path}`);
    }
  }
  return changed;
}

if (import.meta.main) {
  const [command, ref] = process.argv.slice(2);
  const root = process.cwd();
  if (command === 'restore' && ref) {
    for (const line of restoreOwnedPaths(root, ref)) console.log(line);
  } else if (command === 'check' || command === undefined) {
    const problems = checkPack(root);
    for (const problem of problems) console.error(problem);
    if (problems.length > 0) process.exit(1);
    console.log(`${PACK_ROOT}: ${REQUIRED_WORKFLOWS.length} workflows present, none shadowed`);
  } else {
    console.error('Usage: bun run scripts/our-sdlc-pack.ts [check | restore <our ref>]');
    process.exit(2);
  }
}
