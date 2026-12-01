import { describe, expect, test } from 'bun:test';
import { collectStderr } from './provider';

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
