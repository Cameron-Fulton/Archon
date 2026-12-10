/**
 * Work-order mode (`ARCHON_WORK_ORDER_MODE`) and the host environment it trusts.
 *
 * The Factory launcher starts Archon with work-order mode and the one Claude login a run
 * may use. Neither may come from the repository being worked on: its `.archon/.env` is
 * loaded into `process.env` after the user scope, and its `<cwd>/.env` names keys the
 * boot strip deletes. So what the mode and the login are read from is the environment as
 * it stood before the repository scope loaded: {@link trustedHostEnv}.
 */
import { ARCHON_HOME_INPUT_KEYS } from './home-input-keys';

const TRUTHY = new Set(['1', 'true']);
const FALSY = new Set(['', '0', 'false']);

export const WORK_ORDER_MODE_KEY = 'ARCHON_WORK_ORDER_MODE';

/** Parse `ARCHON_WORK_ORDER_MODE`. Throws on any other value so a typo cannot disable it. */
export function parseWorkOrderMode(raw: string | undefined): boolean {
  const value = (raw ?? '').trim().toLowerCase();
  if (FALSY.has(value)) return false;
  if (TRUTHY.has(value)) return true;
  throw new Error(
    `${WORK_ORDER_MODE_KEY} must be "true", "false", "1", or "0", not "${(raw ?? '').trim()}"`
  );
}

/** Whether `env` enables work-order mode, treating an invalid value as enabled. */
export function workOrderModeFailClosed(env: NodeJS.ProcessEnv): boolean {
  try {
    return parseWorkOrderMode(env[WORK_ORDER_MODE_KEY]);
  } catch {
    return true;
  }
}

/**
 * Keys the work-order launcher owns: the mode itself, the granted Claude accounts and
 * their tokens, and the Factory relay's endpoint and token.
 */
export function isLauncherOwnedKey(key: string): boolean {
  const name = key.toUpperCase();
  return (
    name === WORK_ORDER_MODE_KEY ||
    name.startsWith('ARCHON_CLAUDE_ACCOUNT') ||
    name === 'ANTHROPIC_BASE_URL' ||
    name === 'ANTHROPIC_AUTH_TOKEN'
  );
}

/**
 * Keys that carry or select a Claude login: the granted accounts and their tokens, every
 * Anthropic setting, and Claude Code's own key, token and helper inputs. In work-order mode a
 * process that is not the Claude call itself gets none of them. The provider's
 * `COMPETING_AUTH_KEYS` must all match; a test in `@archon/providers` holds that.
 */
export function isClaudeLoginKey(key: string): boolean {
  const name = key.toUpperCase();
  return (
    name.startsWith('ARCHON_CLAUDE_ACCOUNT') ||
    name.startsWith('ANTHROPIC_') ||
    name === 'CLAUDE_API_KEY' ||
    name.startsWith('CLAUDE_CODE_OAUTH_TOKEN') ||
    name.startsWith('CLAUDE_CODE_API_KEY')
  );
}

/** Interpreter and shell switches that load code, and settings that replace trusted certificates. */
const LOADER_INJECTION_KEYS = new Set([
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  'CURL_CA_BUNDLE',
  'REQUESTS_CA_BUNDLE',
  'GCONV_PATH',
  'BASH_ENV',
  'ENV',
  'SHELLOPTS',
  'BASHOPTS',
  'PS4',
  'PROMPT_COMMAND',
  'ZDOTDIR',
  'PYTHONSTARTUP',
  'PYTHONPATH',
  'PYTHONHOME',
  'PERL5OPT',
  'PERL5LIB',
  'PERLLIB',
  'RUBYOPT',
  'RUBYLIB',
  'JAVA_TOOL_OPTIONS',
  '_JAVA_OPTIONS',
]);

/**
 * Keys that change how a runtime loads code, whom it trusts or where its traffic goes: the
 * dynamic loader's, Bun's, Node's (except NODE_ENV), any proxy (except NO_PROXY) and the
 * interpreter and shell switches above. PATH and GIT_* are not on it: the engine delivers
 * the `archon` shim's search path and the run's git credential helper through them.
 */
export function isLoaderInjectionKey(key: string): boolean {
  const name = key.toUpperCase();
  return (
    name.startsWith('LD_') ||
    name.startsWith('DYLD_') ||
    name.startsWith('BUN_') ||
    (name.startsWith('NODE_') && name !== 'NODE_ENV') ||
    (name.endsWith('_PROXY') && name !== 'NO_PROXY') ||
    LOADER_INJECTION_KEYS.has(name)
  );
}

/**
 * Keys that pick the executable a credentialed call runs, or the directory a CLI loads its
 * settings, hooks and stored login from: any `*_BIN_PATH` or `*_BINARY_PATH` pin, and
 * Claude Code's config, secure-storage and remote tools locations. In work-order mode only
 * the launcher's values count. (`ARCHON_CLI_COMMAND` is not here: the engine itself hands
 * it to every node through the request env.)
 */
export function isExecutableSelectorKey(key: string): boolean {
  const name = key.toUpperCase();
  return (
    name.endsWith('_BIN_PATH') ||
    name.endsWith('_BINARY_PATH') ||
    name === 'CLAUDE_CONFIG_DIR' ||
    name === 'CLAUDE_SECURESTORAGE_CONFIG_DIR' ||
    name === 'CLAUDE_REMOTE_TOOLS_BRIDGE_URL'
  );
}

/**
 * Keys `~/.archon/.env` may not set or change once the launcher has started Archon in
 * work-order mode: the launcher's own keys and every Claude login key, any provider
 * endpoint (`*_BASE_URL`), the run's repository, the `archon` command scripts re-enter, the
 * keys that move the Archon home, its database, executable lookup (PATH), git's and gh's
 * configuration and logins (`GIT_*`, `GH_*`, `GITHUB_TOKEN`), CLI config homes (`XDG_*`,
 * `CODEX_HOME`), loader and proxy settings, and executable pins. The Factory points
 * ARCHON_HOME into the agent's own home and never writes this file itself, so the agent can
 * write it.
 */
export function isWorkOrderProtectedKey(key: string): boolean {
  const name = key.toUpperCase();
  return (
    isLauncherOwnedKey(name) ||
    isClaudeLoginKey(name) ||
    name.endsWith('_BASE_URL') ||
    name === 'ARCHON_RUN_REPOSITORY' ||
    // The run a nested `archon forge` call speaks for: pr.merge's own-PR check reads it.
    name === 'WORKFLOW_ID' ||
    name === 'ARCHON_CLI_COMMAND' ||
    name === 'PATH' ||
    name === 'DATABASE_URL' ||
    name === 'CODEX_HOME' ||
    name === 'GITHUB_TOKEN' ||
    name.startsWith('GH_') ||
    name.startsWith('GIT_') ||
    name.startsWith('XDG_') ||
    (ARCHON_HOME_INPUT_KEYS as readonly string[]).includes(name) ||
    isLoaderInjectionKey(name) ||
    isExecutableSelectorKey(name)
  );
}

let trusted: NodeJS.ProcessEnv | undefined;

/**
 * Record `process.env` as it stands before a repository's `.archon/.env` loads. Called by
 * `loadArchonEnv` once the user scope is in (in work-order mode, without any
 * {@link isWorkOrderProtectedKey} change it asked for); the first record wins, so a later
 * load in the same process (a test, a second entry point) cannot replace it.
 */
export function recordTrustedHostEnv(env: NodeJS.ProcessEnv): void {
  trusted ??= Object.freeze({ ...env });
}

/**
 * The host environment from before any repository env loaded: what work-order mode and the
 * Factory's Claude login are read from. A process that never loaded Archon's env files (a
 * test, an embedding) has no repository layer, so it reads `process.env`.
 */
export function trustedHostEnv(): NodeJS.ProcessEnv {
  return trusted ?? process.env;
}

/** Forget the recorded environment. Tests only. */
export function resetTrustedHostEnvForTests(): void {
  trusted = undefined;
}
