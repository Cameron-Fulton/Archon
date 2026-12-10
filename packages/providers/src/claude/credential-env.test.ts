import { describe, expect, test } from 'bun:test';
import { isClaudeLoginKey } from '@archon/paths/work-order-env';
import { COMPETING_AUTH_KEYS } from './credential-env';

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
