import { describe, expect, test } from 'bun:test';
import { collectStderr, redactChunk, redactThrownError } from './provider';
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

  test('a credential cut in two by shortened tool output is masked in both pieces', () => {
    const chunk = {
      type: 'tool_call_update',
      toolCallId: 'tool-2',
      status: 'completed',
      output: `head ${SECRET.slice(0, 20)}\n…[truncated]…\n${SECRET.slice(12)} tail`,
    } as unknown as MessageChunk;
    const redacted = JSON.stringify(redactChunk(chunk, [SECRET]));
    expect(redacted).not.toContain(SECRET.slice(0, 20));
    expect(redacted).not.toContain(SECRET.slice(12));
    expect(redacted).toContain('head');
    expect(redacted).toContain('tail');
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
