/**
 * Work-order mode (`ARCHON_WORK_ORDER_MODE`) and the host environment it trusts.
 *
 * The Factory launcher starts Archon with work-order mode and the one Claude login a run
 * may use. Neither may come from the repository being worked on: its `.archon/.env` is
 * loaded into `process.env` after the user scope, and its `<cwd>/.env` names keys the
 * boot strip deletes. So what the mode and the login are read from is the environment as
 * it stood before the repository scope loaded: {@link trustedHostEnv}.
 */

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
  return (
    key === WORK_ORDER_MODE_KEY ||
    key === 'ARCHON_CLAUDE_ACCOUNTS' ||
    key.startsWith('ARCHON_CLAUDE_ACCOUNT_') ||
    key === 'ANTHROPIC_BASE_URL' ||
    key === 'ANTHROPIC_AUTH_TOKEN'
  );
}

let trusted: NodeJS.ProcessEnv | undefined;

/**
 * Record `process.env` as it stands before a repository's `.archon/.env` loads. Called by
 * `loadArchonEnv` once the user scope is in; the first record wins, so a later load in the
 * same process (a test, a second entry point) cannot replace it.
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
