/**
 * Cleans process.env at startup — BEFORE any module reads env at init time
 * (notably `@archon/paths/logger` which reads `LOG_LEVEL` during module load).
 *
 * Two concerns handled in one pass:
 *
 * 1. CWD .env isolation: every key named in the target project's .env /
 *    .env.local / .env.development / .env.production is removed, regardless
 *    of its value or source (including shell exports and direnv). A leaked
 *    ANTHROPIC_API_KEY can override Claude subscription auth and incur API
 *    billing; other project keys can override Archon's defaults/environment.
 *    Install credentials belong in ~/.archon/.env, loaded after this strip.
 *    Exception: a detached child (--internal-detached-run-config) gets the six
 *    DETACHED_INSTALL_CONTEXT_KEYS restored afterwards from the trusted detached
 *    config, never from the project .env.
 *
 * 2. Nested Claude Code session markers: When archon is launched from inside a
 *    Claude Code terminal, the parent shell exports CLAUDECODE=1 and several
 *    CLAUDE_CODE_* markers. The Claude Agent SDK leaks process.env into the
 *    spawned child regardless of the explicit `env` option
 *    (see coleam00/Archon#1097), so the only way to prevent the nested-session
 *    deadlock is to delete the markers from process.env at the entry point.
 *    Auth vars (CLAUDE_CODE_OAUTH_TOKEN, CLAUDE_CODE_USE_BEDROCK,
 *    CLAUDE_CODE_USE_VERTEX) are kept.
 */
import { config } from 'dotenv';
import { readFileSync } from 'fs';
import { resolve } from 'path';
import { isLauncherOwnedKey, parseWorkOrderMode, WORK_ORDER_MODE_KEY } from './work-order-env';
import {
  captureDetachedInstallContext,
  restoreDetachedInstallContext,
} from './detached-install-context';

/** Project env filenames parsed for key-name isolation. */
const BUN_AUTO_LOADED_ENV_FILES = ['.env', '.env.local', '.env.development', '.env.production'];

/** CLAUDE_CODE_* vars that are auth-related and must be kept in process.env. */
const CLAUDE_CODE_AUTH_VARS = new Set([
  'CLAUDE_CODE_OAUTH_TOKEN',
  'CLAUDE_CODE_USE_BEDROCK',
  'CLAUDE_CODE_USE_VERTEX',
]);

/** The target repo env files and key names stripCwdEnv() removed. Names only, never values. */
export interface CwdEnvStrip {
  cwd: string;
  files: string[];
  keys: string[];
}

/**
 * Strip every key named in CWD .env files, whatever its value or source
 * (detached children then restore DETACHED_INSTALL_CONTEXT_KEYS), and nested Claude Code session markers from process.env.
 * Keys in ~/.archon/.env (loaded afterward by each entry point) are unaffected.
 * Safe to call even when no CWD .env files exist.
 *
 * Returns what it stripped and prints nothing about it: loadArchonEnv logs it at debug,
 * and `archon doctor` shows it.
 */
export function stripCwdEnv(cwd: string = process.cwd()): CwdEnvStrip {
  const preserveDetachedInstallContext = process.argv
    .slice(2)
    .includes('--internal-detached-run-config');
  const inheritedInstallContext = preserveDetachedInstallContext
    ? captureDetachedInstallContext()
    : undefined;

  const { files, keys } = readCwdEnvKeys(cwd);
  // A work-order launcher's mode survives a target repository's .env naming it. Bun keeps
  // an inherited value over the file's, so a value that is not off came from the launcher
  // or turns the mode on, which only narrows what the run may do.
  const keepWorkOrderMode = !isWorkOrderModeOff(process.env[WORK_ORDER_MODE_KEY]);
  for (const key of keys) {
    if (key === WORK_ORDER_MODE_KEY && keepWorkOrderMode) continue;
    Reflect.deleteProperty(process.env, key);
  }
  if (keepWorkOrderMode) restoreLauncherOwnedKeys(keys);

  // A detached parent already sealed the run config with this install context.
  // Bun's target-repo .env stripping must not delete it before CLI boot can
  // protect it from the later Archon-owned env layers too.
  if (inheritedInstallContext) {
    restoreDetachedInstallContext(inheritedInstallContext);
  }

  stripNestedSessionMarkers();
  stripDebuggerEnv();
  return { cwd, files, keys };
}

function isWorkOrderModeOff(raw: string | undefined): boolean {
  try {
    return !parseWorkOrderMode(raw);
  } catch {
    return false;
  }
}

/**
 * In work-order mode, put back the launcher-owned keys (the granted Claude login, the
 * Factory relay) the strip removed because the target repository's .env names them. Only
 * the value the process was started with counts, never one Bun loaded from that file: on
 * Linux `/proc/self/environ` holds the environment as exec'd. Elsewhere there is no such
 * record, so the keys stay stripped and a call needing the login fails closed.
 */
function restoreLauncherOwnedKeys(stripped: readonly string[]): void {
  const owned = stripped.filter(isLauncherOwnedKey);
  if (owned.length === 0) return;
  const launched = execEnvironment();
  for (const key of owned) {
    const value = launched?.get(key);
    if (value !== undefined) process.env[key] = value;
  }
}

/** The environment this process was exec'd with, where the platform records it. */
function execEnvironment(): ReadonlyMap<string, string> | undefined {
  if (process.platform !== 'linux') return undefined;
  let raw: string;
  try {
    raw = readFileSync('/proc/self/environ', 'utf8');
  } catch {
    return undefined;
  }
  const entries = new Map<string, string>();
  for (const line of raw.split('\0')) {
    const at = line.indexOf('=');
    if (at > 0) entries.set(line.slice(0, at), line.slice(at + 1));
  }
  return entries;
}

function stripNestedSessionMarkers(): void {
  // Pattern-matched (not hardcoded) so new CLAUDE_CODE_* markers added by
  // future Claude Code versions are automatically handled.
  if (process.env.CLAUDECODE) {
    Reflect.deleteProperty(process.env, 'CLAUDECODE');
  }
  for (const key of Object.keys(process.env)) {
    if (key.startsWith('CLAUDE_CODE_') && !CLAUDE_CODE_AUTH_VARS.has(key)) {
      Reflect.deleteProperty(process.env, key);
    }
  }
}

function stripDebuggerEnv(): void {
  // Strip debugger vars that crash Claude Code subprocesses
  // See: https://github.com/anthropics/claude-code/issues/4619
  Reflect.deleteProperty(process.env, 'NODE_OPTIONS');
  Reflect.deleteProperty(process.env, 'VSCODE_INSPECTOR_OPTIONS');
  // Bun inspector vars (BUN_INSPECT, BUN_INSPECT_NOTIFY, ...) injected by IDE
  // debuggers (e.g. PyCharm's Bun plugin) make every spawned bun subprocess try
  // to bind the parent's debug socket → EADDRINUSE crash loop (see #2030).
  // Bun read these before user code ran, so deleting them here never detaches
  // the CURRENT process from its debugger — it only stops the leak into children.
  // Pattern-matched so future BUN_INSPECT_* additions are covered too.
  for (const key of Object.keys(process.env)) {
    if (key.startsWith('BUN_INSPECT')) {
      Reflect.deleteProperty(process.env, key);
    }
  }
}

/**
 * The env files in `cwd` that name keys, and the sorted key names; never values. The
 * single source for what the guard strips: stripCwdEnv() and loadArchonEnv's debug
 * record read it.
 */
export function readCwdEnvKeys(cwd: string): { files: string[]; keys: string[] } {
  const keys = new Set<string>();
  const files: string[] = [];
  for (const filename of BUN_AUTO_LOADED_ENV_FILES) {
    const filepath = resolve(cwd, filename);
    // dotenv.config with processEnv:{} parses without writing to process.env.
    // quiet:true suppresses dotenv's `[dotenv@...] injecting env …` tip line —
    // which always reports (0) here because processEnv:{} is a throwaway object
    // and would mislead operators into thinking the file was empty (see #1302).
    const result = config({ path: filepath, processEnv: {}, quiet: true });
    if (result.error) {
      // ENOENT is expected (file simply doesn't exist) — all others are unexpected
      const code = (result.error as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT') {
        process.stderr.write(
          `[archon] Warning: could not parse ${filepath} for CWD env stripping: ${result.error.message}\n`
        );
      }
      continue;
    }
    const parsedKeys = Object.keys(result.parsed ?? {});
    if (parsedKeys.length === 0) continue;
    files.push(filename);
    for (const key of parsedKeys) keys.add(key);
  }
  return { files, keys: [...keys].sort() };
}
