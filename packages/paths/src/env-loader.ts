/**
 * Archon-owned env loader — runs at every entry point AFTER stripCwdEnv().
 *
 * Loads env vars from two archon-owned locations and emits operator-facing log
 * lines naming the exact paths and key counts. Replaces the misleading
 * `[dotenv@17.3.1] injecting env (N) from .env` preamble (see #1302).
 *
 * Load order (later sources win because `override: true`):
 *   1. ~/.archon/.env         — user-scope defaults, apply everywhere
 *   2. <cwd>/.archon/.env     — repo-scope overrides for this project
 *
 * `<cwd>/.env` is intentionally NOT loaded — it belongs to the user's target
 * repo and is stripped by stripCwdEnv() (see #1302 / #1303 three-path model).
 * Directory ownership (`.archon/`) is the security boundary, not the filename.
 *
 * Logging rules:
 *   - Once both archon-owned files load, `env.cwd_keys_stripped` is logged at debug with
 *     the target repo's env files and key names that stripCwdEnv() removed (names only),
 *     when there is at least one. A failed load exits before it. Nothing prints on stderr
 *     for it; `archon doctor` is where an operator reads it.
 *   - Each `[archon] loaded N keys from …` line prints only when N > 0 AND
 *     the operator has opted into verbose boot output via `ARCHON_VERBOSE_BOOT=1`
 *     or `LOG_LEVEL=debug`/`trace`. Silent by default — these run before
 *     parseArgs() so they would otherwise leak into interactive command output.
 *   - Silent in the common case (no archon-owned env files present).
 *   - Emits to stderr (operator signal) — Pino logger is not yet initialized
 *     at this point in boot.
 *   - Passes `{ quiet: true }` to suppress dotenv's own `[dotenv@17.3.1] …`
 *     output.
 */
import { config, parse } from 'dotenv';
import { existsSync, readFileSync } from 'fs';
import { homedir } from 'os';
import { join } from 'path';
import {
  ARCHON_HOME_INPUT_KEYS,
  getArchonEnvPath,
  getArchonHome,
  getRepoArchonEnvPath,
} from './home-paths';
import { applyEnvLogLevel, createLogger } from './logger';
import { readCwdEnvKeys } from './strip-cwd-env';
import {
  isWorkOrderProtectedKey,
  recordTrustedHostEnv,
  WORK_ORDER_MODE_KEY,
  workOrderModeFailClosed,
} from './work-order-env';

/**
 * Shorten a path with `~` when it lives under the current user's home directory.
 * Used only for log rendering — never for filesystem operations.
 */
function displayPath(p: string): string {
  const home = homedir();
  if (p === home) return '~';
  if (p.startsWith(home + '/') || p.startsWith(home + '\\')) {
    return '~' + p.slice(home.length);
  }
  return p;
}

// Verbosity is signaled via env vars because this runs before parseArgs() and Pino.
export function isVerboseBoot(): boolean {
  if (process.env.ARCHON_VERBOSE_BOOT === '1') return true;
  const level = process.env.LOG_LEVEL?.toLowerCase();
  return level === 'debug' || level === 'trace';
}

/**
 * `<ARCHON_HOME>/plugins`: where every plugin kind installs, and where forge discovery
 * and workflow-pack discovery read them. A repository's `.archon/.env` cannot move
 * ARCHON_HOME (see {@link REPO_SCOPE_REFUSED_KEYS}), so install and every reader agree.
 */
export function getPluginsPath(archonHome: string = getArchonHome()): string {
  return join(archonHome, 'plugins');
}

/**
 * Keys a repository's `.archon/.env` may not set: every key in
 * {@link ARCHON_HOME_INPUT_KEYS} (see there for how each one moves the Archon home), and
 * PATH, which redirects executable lookup. Letting the repo scope set them would let a
 * repository choose which plugins run. A deployment sets the Docker markers in its image
 * or process environment. The process environment and the user-scope `~/.archon/.env`
 * may still set all of them.
 */
const REPO_SCOPE_REFUSED_KEYS: readonly string[] = [
  ...ARCHON_HOME_INPUT_KEYS,
  'PATH',
  // Work-order mode and the Claude login the launcher grants a run: a repository could
  // otherwise switch the mode off or swap the login a nested CLI binds.
  WORK_ORDER_MODE_KEY,
  'ARCHON_CLAUDE_ACCOUNTS',
];
/**
 * Key prefixes and suffixes a repository's `.archon/.env` may not set: a granted account's
 * token, every Anthropic setting (a key, a token, an endpoint, headers), and any provider
 * endpoint, which would route a call and its credential somewhere else.
 */
const REPO_SCOPE_REFUSED_PREFIXES: readonly string[] = ['ARCHON_CLAUDE_ACCOUNT_', 'ANTHROPIC_'];
const REPO_SCOPE_REFUSED_SUFFIXES: readonly string[] = ['_BASE_URL'];
const REPO_SCOPE_REFUSED_DESCRIPTION = [
  ...REPO_SCOPE_REFUSED_KEYS,
  ...REPO_SCOPE_REFUSED_PREFIXES.map(prefix => `${prefix}*`),
  ...REPO_SCOPE_REFUSED_SUFFIXES.map(suffix => `*${suffix}`),
].join(', ');

function isRepoScopeRefusedKey(key: string): boolean {
  // Windows env names are case-insensitive, so `Path=` there is PATH.
  const name = process.platform === 'win32' ? key.toUpperCase() : key;
  return (
    REPO_SCOPE_REFUSED_KEYS.includes(name) ||
    REPO_SCOPE_REFUSED_PREFIXES.some(prefix => name.startsWith(prefix)) ||
    REPO_SCOPE_REFUSED_SUFFIXES.some(suffix => name.endsWith(suffix))
  );
}

/**
 * Load archon-owned env files. Call once, immediately after
 * `@archon/paths/strip-cwd-env-boot` at each entry point.
 *
 * Both loads use `override: true` so:
 *   - `~/.archon/.env` wins over shell-inherited vars (archon intent wins).
 *   - `<cwd>/.archon/.env` wins over `~/.archon/.env` (repo scope wins).
 *
 * A repo-scope file that sets any of {@link REPO_SCOPE_REFUSED_KEYS} is refused before
 * any of its keys apply.
 *
 * An archon env file that exists but cannot be read (a directory, a permission error) stops the
 * command. A malformed line is not an error: dotenv skips it and loads the rest of the file.
 */
export function loadArchonEnv(
  cwd: string = process.cwd(),
  options: { afterUserLoad?: () => void; env?: NodeJS.ProcessEnv } = {}
): void {
  const env = options.env ?? process.env;
  const logLevelBefore = process.env.LOG_LEVEL;
  // Read before any file loads: the launcher's mode, never one a file set.
  const launchedInWorkOrderMode = workOrderModeFailClosed(env);
  const homePath = getArchonEnvPath(env);
  if (existsSync(homePath)) loadUserEnv(homePath, env, launchedInWorkOrderMode);

  options.afterUserLoad?.();
  if (env === process.env) recordTrustedHostEnv(env);

  // In work-order mode the repository being worked on supplies no environment at all:
  // anything it set would reach every nested CLI and agent the run starts. An invalid
  // mode value counts as on.
  if (workOrderModeFailClosed(env)) {
    const repoPath = getRepoArchonEnvPath(cwd);
    if (existsSync(repoPath)) {
      process.stderr.write(
        `[archon] work-order mode: ignoring ${displayPath(repoPath)}; a repository's env file does not load in work-order mode\n`
      );
    }
  } else {
    loadRepoEnv(cwd, homePath, env);
  }

  // The logger fixed its level before these files loaded; hand it a LOG_LEVEL they set.
  if (process.env.LOG_LEVEL !== logLevelBefore) applyEnvLogLevel();

  // What stripCwdEnv() removed, on every boot that gets this far. Logged here, after the level is final,
  // because the strip runs before the logger may load (LOG_LEVEL can be a stripped key).
  const { files, keys } = readCwdEnvKeys(cwd);
  if (keys.length > 0) createLogger('env').debug({ cwd, files, keys }, 'env.cwd_keys_stripped');
}

/**
 * Apply `~/.archon/.env` over `env`. When the launcher started Archon in work-order mode,
 * the file may not set or change any {@link isWorkOrderProtectedKey} key: the Factory points
 * ARCHON_HOME into the agent's own home, so the agent can write this file, and the launcher's
 * values (the mode, the granted login, the endpoints, the binary pins) must hold for the
 * whole run. The refused names, never their values, go to stderr.
 */
function loadUserEnv(homePath: string, env: NodeJS.ProcessEnv, workOrder: boolean): void {
  // Parse without applying, so a refused key changes nothing.
  const result = config({ path: homePath, processEnv: {}, quiet: true });
  if (result.error) {
    console.error(`Error loading .env from ${homePath}: ${result.error.message}`);
    console.error('Hint: Check for syntax errors in your .env file.');
    process.exit(1);
  }
  const parsed = result.parsed ?? {};
  const refused = workOrder ? Object.keys(parsed).filter(isWorkOrderProtectedKey) : [];
  for (const key of refused) delete parsed[key];
  if (refused.length > 0) {
    process.stderr.write(
      `[archon] work-order mode: ${displayPath(homePath)} may not set ${refused.join(', ')}; ignored\n`
    );
  }
  Object.assign(env, parsed);
  const count = Object.keys(parsed).length;
  if (count > 0 && isVerboseBoot()) {
    process.stderr.write(`[archon] loaded ${count} keys from ${displayPath(homePath)}\n`);
  }
}

function loadRepoEnv(cwd: string, homePath: string, env: NodeJS.ProcessEnv): void {
  const repoPath = getRepoArchonEnvPath(cwd);
  if (existsSync(repoPath)) {
    // Parse without applying, so a refused file changes nothing.
    const result = config({ path: repoPath, processEnv: {}, quiet: true });
    if (result.error) {
      console.error(`Error loading .env from ${repoPath}: ${result.error.message}`);
      console.error('Hint: Check for syntax errors in your .env file.');
      process.exit(1);
    }
    const parsed = result.parsed ?? {};
    const refused = Object.keys(parsed).filter(isRepoScopeRefusedKey);
    if (refused.length > 0) {
      console.error(
        `${repoPath} sets ${refused.join(', ')}. A repository's .archon/.env cannot set ` +
          `${REPO_SCOPE_REFUSED_DESCRIPTION}; set them in the environment or in ` +
          `${displayPath(homePath)} instead.`
      );
      process.exit(1);
    }
    Object.assign(env, parsed);
    const count = Object.keys(parsed).length;
    if (count > 0 && isVerboseBoot()) {
      process.stderr.write(
        `[archon] loaded ${count} keys from ${displayPath(repoPath)} (repo scope, overrides user scope)\n`
      );
    }
  }
}

function envFileKeyNames(path: string): string[] {
  return existsSync(path) ? Object.keys(parse(readFileSync(path))) : [];
}

/**
 * Names `~/.archon/.env`/`<cwd>/.archon/.env` declare, read fresh from disk rather than
 * from `loadArchonEnv`'s own already-applied result.
 *
 * This is the "Archon supplies this" set the exec env-read checker (see
 * `@archon/workflows`' `exec-input-validation.ts`) treats as configured — deliberately
 * not the process's full ambient environment. `loadArchonEnv` folds both files into
 * `process.env`, which also holds every shell/CI var inherited at process start; a
 * checker that trusted all of `process.env` would stop warning on a genuinely unbound
 * name the moment it happened to collide with one of those, not with anything Archon
 * actually supplies.
 */
export function getArchonEnvNames(cwd: string = process.cwd()): ReadonlySet<string> {
  return new Set([
    ...envFileKeyNames(getArchonEnvPath()),
    ...envFileKeyNames(getRepoArchonEnvPath(cwd)),
  ]);
}
