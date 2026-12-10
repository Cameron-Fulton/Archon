import { describe, expect, test } from 'bun:test';
import { claudeLoginValues, collectStderr, redactChunk, redactThrownError } from './provider';
import type { MessageChunk } from '../types';

const SECRET = 'fixture-granted-token-0123456789';

describe('Claude stderr redaction', () => {
  test('a credential split across chunks is redacted whole', () => {
    const lines: string[] = [];
    const onStderr = collectStderr(lines, [SECRET]);
    onStderr('Authorization: Bearer fixture-granted');
    onStderr('-token-0123456789\nnext line\n');
    expect(lines.join('\n')).not.toContain('fixture-granted');
    expect(lines).toEqual(['Authorization: Bearer [REDACTED]', 'next line']);
  });

  test('a credential straddling a forced cut of an over-long line is still redacted whole', () => {
    const lines: string[] = [];
    const onStderr = collectStderr(lines, [SECRET]);
    const filler = 'x'.repeat(64 * 1024 - 10);
    onStderr(`${filler}${SECRET.slice(0, 15)}`);
    onStderr(`${SECRET.slice(15)}\n`);
    const all = lines.join('');
    expect(all).not.toContain(SECRET.slice(0, 15));
    expect(all).not.toContain(SECRET.slice(15));
    expect(all).toContain('[REDACTED]');
  });

  test('a whole credential ending exactly at an over-long chunk is never cut in two', () => {
    const lines: string[] = [];
    const onStderr = collectStderr(lines, [SECRET]);
    onStderr(`${'y'.repeat(64 * 1024)}${SECRET}`);
    onStderr(' end\n');
    const all = lines.join('');
    for (const part of [SECRET.slice(0, 1), SECRET.slice(1)]) {
      expect(all.includes(`y${part}`) || all.includes(SECRET.slice(1))).toBe(false);
    }
    expect(all).toContain('[REDACTED]');
  });

  test("the SDK's own copy of stderr inside a thrown error is redacted, and the error keeps its class", () => {
    class ExitError extends Error {}
    const error = new ExitError(
      `Claude Code process exited with code 1\nAuthorization: Bearer ${SECRET}`
    );
    redactThrownError(error, [SECRET, '1']);
    expect(error).toBeInstanceOf(ExitError);
    expect(error.message).not.toContain(SECRET);
    expect(error.stack ?? '').not.toContain(SECRET);
    // a short value under a secret-sounding name is not masked
    expect(error.message).toContain('code 1');
  });

  test("a command's printed output that carries the login is redacted before Archon keeps it", () => {
    const chunk = {
      type: 'tool_call_update',
      toolCallId: 'tool-1',
      status: 'completed',
      output: `CLAUDE_CODE_OAUTH_TOKEN=${SECRET}`,
      nested: { lines: [`token ${SECRET}`, 'clean'] },
    } as unknown as MessageChunk;
    const redacted = JSON.stringify(redactChunk(chunk, [SECRET]));
    expect(redacted).not.toContain(SECRET);
    expect(redacted).toContain('clean');
    expect(redactChunk(chunk, [])).toBe(chunk);
  });

  test('the work-order login cut in two by shortened tool output is masked in both pieces', () => {
    const LOGIN = 'sk-ant-oat01-fixture-granted-login-0123456789abcdef';
    const chunk = {
      type: 'tool_call_update',
      toolCallId: 'tool-2',
      status: 'completed',
      output: `head ${LOGIN.slice(0, 30)}\n…[truncated]…\n${LOGIN.slice(18)} tail`,
    } as unknown as MessageChunk;
    const redacted = JSON.stringify(redactChunk(chunk, [LOGIN], [LOGIN]));
    expect(redacted).not.toContain(LOGIN.slice(0, 30));
    expect(redacted).not.toContain(LOGIN.slice(18));
    expect(redacted).toContain('head');
    expect(redacted).toContain('tail');
  });

  test('other credential values are removed whole only, so ordinary text survives', () => {
    const databaseUrl = 'postgres://user:pw@db.internal:5432/app';
    const chunk = {
      type: 'result',
      output: 'connected to postgres at https://example.invalid/pr/12',
    } as unknown as MessageChunk;
    const redacted = JSON.stringify(
      redactChunk(chunk, [databaseUrl, 'https://example.invalid/key'])
    );
    expect(redacted).toContain('postgres');
    expect(redacted).toContain('https://example.invalid/pr/12');
  });

  test('a login nested deeper than the walk is still redacted, never passed through', () => {
    const login = 'sk-ant-oat01-fixture-granted-login-0123456789abcdef';
    let nested: Record<string, unknown> = { leaf: `token ${login}` };
    for (let level = 0; level < 20; level++) nested = { next: nested };
    const chunk = { type: 'result', structuredOutput: nested } as unknown as MessageChunk;
    expect(JSON.stringify(redactChunk(chunk, [login], [login]))).not.toContain(login);
  });

  test("a structured output's property names are redacted too, and two that redact alike both stay", () => {
    const login = 'sk-ant-oat01-fixture-granted-login-0123456789abcdef';
    const other = 'fixture-other-credential-value-9876543210';
    const chunk = {
      type: 'result',
      structuredOutput: {
        [login]: 'first',
        [other]: 'second',
        verdict: 'ready',
        nested: { [`cut ${login.slice(0, 30)}`]: 'third' },
      },
    } as unknown as MessageChunk;
    const redacted = redactChunk(chunk, [login, other], [login]) as unknown as {
      structuredOutput: Record<string, unknown>;
    };
    const text = JSON.stringify(redacted);
    expect(text).not.toContain(login.slice(0, 30));
    expect(text).not.toContain(other);
    expect(redacted.structuredOutput.verdict).toBe('ready');
    // Both whole-credential keys redact to the same text; each value keeps its own entry.
    expect(Object.keys(redacted.structuredOutput)).toEqual([
      '[REDACTED]',
      '[REDACTED]#2',
      'verdict',
      'nested',
    ]);
    expect(text).toContain('first');
    expect(text).toContain('second');
    expect(text).toContain('third');
  });

  test('a cut piece of the login in a thrown error is masked too', () => {
    const login = 'sk-ant-oat01-fixture-granted-login-0123456789abcdef';
    const error = new Error(`exited: ...${login.slice(20)}`);
    redactThrownError(error, [login], [login]);
    expect(error.message).not.toContain(login.slice(20));
  });

  test('every Claude login or key has its pieces masked, in any mode; an address never does', () => {
    const login = 'sk-ant-oat01-fixture-granted-login-0123456789abcdef';
    const key = 'sk-ant-api03-fixture-paid-key-0123456789abcdef';
    expect(
      claudeLoginValues({
        CLAUDE_CODE_OAUTH_TOKEN: login,
        ANTHROPIC_API_KEY: key,
        ANTHROPIC_AUTH_TOKEN: 'short',
        CLAUDE_API_KEY: 'https://example.invalid/not-a-key',
        DATABASE_URL: 'postgres://user:pw@db.internal:5432/app',
      })
    ).toEqual([login, key]);
  });

  test('an unfinished last line is kept, redacted, and replaced as it grows', () => {
    const lines: string[] = [];
    const onStderr = collectStderr(lines, [SECRET]);
    onStderr('first\nAuthorization: Bearer fixture-granted-token');
    // the part of the credential that has arrived is masked as well
    expect(lines).toEqual(['first', 'Authorization: Bearer [REDACTED]']);
    onStderr('-0123456789');
    expect(lines).toEqual(['first', 'Authorization: Bearer [REDACTED]']);
    onStderr(' done\n');
    expect(lines).toEqual(['first', 'Authorization: Bearer [REDACTED] done']);
  });
});
