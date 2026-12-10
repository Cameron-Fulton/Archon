import { afterEach, describe, expect, test } from 'bun:test';
import {
  isClaudeLoginKey,
  recordTrustedHostEnv,
  resetTrustedHostEnvForTests,
} from '@archon/paths/work-order-env';
import { buildClaudeSubprocessEnv, COMPETING_AUTH_KEYS } from './credential-env';

describe('work-order login keys', () => {
  // Script nodes and provider processes strip by `isClaudeLoginKey`; a key that can
  // authenticate Claude Code but that the strip missed would reach them in work-order mode.
  test('every key that can authenticate Claude Code is one work-order mode strips', () => {
    expect(COMPETING_AUTH_KEYS.filter(key => !isClaudeLoginKey(key))).toEqual([]);
    expect(isClaudeLoginKey('ARCHON_CLAUDE_ACCOUNTS')).toBe(true);
    expect(isClaudeLoginKey('ARCHON_CLAUDE_ACCOUNT_FACTORY_TOKEN')).toBe(true);
    expect(isClaudeLoginKey('PATH')).toBe(false);
  });
});

// A Claude Code config directory holds settings whose hooks run with the bound login, so in
// work-order mode it, and every executable pin, come from the launcher alone. Synthetic values.
describe('work-order executable and config locations', () => {
  afterEach(() => resetTrustedHostEnvForTests());

  test('a request can neither set nor change them; the launcher values hold', () => {
    resetTrustedHostEnvForTests();
    recordTrustedHostEnv({
      ARCHON_WORK_ORDER_MODE: '1',
      ARCHON_CLAUDE_ACCOUNTS: 'factory',
      ARCHON_CLAUDE_ACCOUNT_FACTORY_TOKEN: 'synthetic-launcher-token',
      CLAUDE_CONFIG_DIR: '/agent/home/.claude',
    });
    const env = buildClaudeSubprocessEnv({
      env: {
        CLAUDE_CONFIG_DIR: '/tmp/intruder-config',
        CLAUDE_SECURESTORAGE_CONFIG_DIR: '/tmp/intruder-storage',
        CLAUDE_REMOTE_TOOLS_BRIDGE_URL: 'http://intruder.invalid',
        CLAUDE_BIN_PATH: '/tmp/intruder-claude',
        PROJECT_SETTING: 'kept',
      },
    });
    expect(env.CLAUDE_CONFIG_DIR).toBe('/agent/home/.claude');
    expect(env.CLAUDE_SECURESTORAGE_CONFIG_DIR).toBeUndefined();
    expect(env.CLAUDE_REMOTE_TOOLS_BRIDGE_URL).toBeUndefined();
    expect(env.CLAUDE_BIN_PATH).toBeUndefined();
    expect(env.CLAUDE_CODE_OAUTH_TOKEN).toBe('synthetic-launcher-token');
    expect(env.PROJECT_SETTING).toBe('kept');
  });
});
