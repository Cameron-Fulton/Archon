import { SETTING_SOURCES } from '@archon/paths/skills';
import { checkCredentialRequestSchema } from '@archon/provider-contract/plugin/wire';
import { expect, mock, test } from 'bun:test';
import { PassThrough } from 'node:stream';
import * as childProcess from 'node:child_process';
import type { AccountInfo, Options } from '@anthropic-ai/claude-agent-sdk';
import { buildRequestSubprocessEnv, ClaudeProvider } from './claude/provider';
import { CopilotProvider } from './community/copilot/provider';
import { OpencodeProvider } from './community/opencode/provider';

let account: AccountInfo = {};
const close = mock(() => {});
const accountInfo = mock(async () => account);
const query = mock((_request: { options: Options; prompt: unknown }) => ({ accountInfo, close }));
mock.module('@anthropic-ai/claude-agent-sdk', () => ({ query }));
const startRuntime = mock(() => {
  throw new Error('Native credential check must not start a runtime');
});
mock.module('@github/copilot-sdk', () => ({ CopilotClient: startRuntime }));
mock.module('@opencode-ai/sdk', () => ({
  createOpencode: startRuntime,
  createOpencodeClient: startRuntime,
}));
const request = () => ({ env: { PREFLIGHT_TEST: 'value' }, signal: new AbortController().signal });

for (const entry of [
  { account: {}, expected: 'not_connected' },
  { account: { apiKeySource: 'none', tokenSource: 'none' }, expected: 'not_connected' },
  // The shapes the Claude Code CLI reports for a logged-out user and a claude.ai
  // subscription login: a subscription names the account but no credential source.
  { account: { tokenSource: 'none', apiProvider: 'firstParty' }, expected: 'not_connected' },
  {
    account: {
      email: 'user@example.com',
      organization: 'Example',
      subscriptionType: 'Claude Max',
      apiProvider: 'firstParty',
    },
    expected: 'usable',
  },
  { account: { apiKeySource: 'ANTHROPIC_API_KEY' }, expected: 'usable' },
  { account: { apiProvider: 'bedrock' }, expected: 'not_checked' },
] as const) {
  test(`Claude native account ${JSON.stringify(entry.account)}: ${entry.expected}`, async () => {
    account = entry.account;
    const before = close.mock.calls.length;
    expect(await new ClaudeProvider().checkCredential(request())).toMatchObject({
      state: entry.expected,
      source: 'native',
    });
    expect(close.mock.calls.length).toBe(before + 1);
    const call = query.mock.calls.at(-1)?.[0];
    expect(call?.options.env).toMatchObject({ PREFLIGHT_TEST: 'value' });
    expect(call?.options.strictMcpConfig).toBe(true);
    expect(call?.options.plugins).toEqual([]);
    const input = call?.prompt;
    expect(typeof input).not.toBe('string');
  });
}
test('Claude runtime failure is inconclusive, never usable', async () => {
  accountInfo.mockRejectedValueOnce(new Error('runtime unavailable: secret-test-key'));
  expect(
    await new ClaudeProvider().checkCredential({
      ...request(),
      env: { API_KEY: 'secret-test-key' },
    })
  ).toEqual({
    state: 'check_failed',
    source: 'native',
    evidence: 'runtime unavailable: [REDACTED]',
  });
});

test('the Factory grant binds Claude preflight and execution to one subscription', async () => {
  const overrides = {
    ARCHON_WORK_ORDER_MODE: '1',
    ARCHON_CLAUDE_ACCOUNTS: 'granted',
    ARCHON_CLAUDE_ACCOUNT_GRANTED_TOKEN: 'fixture-granted-token',
    ARCHON_CLAUDE_ACCOUNT_OTHER_TOKEN: 'fixture-other-token',
    ANTHROPIC_BASE_URL: '',
    ANTHROPIC_AUTH_TOKEN: '',
  };
  const previous = Object.entries(overrides).map(([key]) => [key, process.env[key]] as const);
  Object.assign(process.env, overrides);
  try {
    const credentialRequest = {
      ...request(),
      env: {
        ANTHROPIC_API_KEY: 'fixture-paid-key',
        CLAUDE_CODE_OAUTH_TOKEN: 'fixture-ungranted-token',
        CLAUDE_CODE_USE_BEDROCK: '1',
      },
    };
    account = { tokenSource: 'CLAUDE_CODE_OAUTH_TOKEN', apiProvider: 'firstParty' };
    expect(await new ClaudeProvider().checkCredential(credentialRequest)).toEqual({
      state: 'usable',
      source: 'native',
    });
    const preflight = query.mock.calls.at(-1)?.[0].options;
    const execution = buildRequestSubprocessEnv(credentialRequest);
    expect(preflight?.settings).toEqual({ apiKeyHelper: '' });
    for (const env of [preflight?.env, execution]) {
      expect(env?.CLAUDE_CODE_OAUTH_TOKEN === 'fixture-granted-token').toBe(true);
      expect(env?.ANTHROPIC_API_KEY === undefined).toBe(true);
      expect(env?.CLAUDE_CODE_USE_BEDROCK).toBe('0');
      expect(Object.keys(env ?? {}).some(key => key.startsWith('ARCHON_CLAUDE_ACCOUNT'))).toBe(
        false
      );
    }
    process.env.ARCHON_WORK_ORDER_MODE = ' TRUE ';
    expect(
      buildRequestSubprocessEnv(credentialRequest).CLAUDE_CODE_OAUTH_TOKEN ===
        'fixture-granted-token'
    ).toBe(true);
    process.env.ARCHON_WORK_ORDER_MODE = 'yes';
    expect(() => buildRequestSubprocessEnv(credentialRequest)).toThrow(
      'Invalid host work-order mode'
    );
    process.env.ARCHON_WORK_ORDER_MODE = 'true';

    expect(() =>
      buildRequestSubprocessEnv({ env: { ANTHROPIC_BASE_URL: 'https://example.invalid' } })
    ).toThrow('Conflicting Claude grant credential or endpoint');
    expect(() =>
      buildRequestSubprocessEnv({
        env: { ANTHROPIC_API_KEY: 'fixture-paid-key' },
        userCredentialEnvKeys: ['ANTHROPIC_API_KEY'],
      })
    ).toThrow('Conflicting Claude grant credential or endpoint');
    expect(() =>
      buildRequestSubprocessEnv({
        execContext: { kind: 'container', containerId: 'runner', execUser: 'worker' },
      })
    ).toThrow('Expected one host Claude grant account');
    process.env.ARCHON_CLAUDE_ACCOUNTS = 'granted,other';
    expect(() => buildRequestSubprocessEnv(credentialRequest)).toThrow(
      'Expected one host Claude grant account'
    );
    process.env.ARCHON_CLAUDE_ACCOUNTS = 'missing';
    expect(() => buildRequestSubprocessEnv(credentialRequest)).toThrow(
      'Claude grant account credential is missing'
    );
    // no granted account: an ambient or delivered login is refused, never used
    delete process.env.ARCHON_CLAUDE_ACCOUNTS;
    expect(() => buildRequestSubprocessEnv(credentialRequest)).toThrow(
      'Work-order mode needs one granted Claude account'
    );
    // an endpoint that did not come from the Factory's host environment never stands in for the
    // granted login, not even a loopback one a repository's config could name
    for (const url of ['http://127.0.0.1:41234', 'https://example.invalid']) {
      expect(() => buildRequestSubprocessEnv({ env: { ANTHROPIC_BASE_URL: url } })).toThrow(
        'Work-order mode needs one granted Claude account'
      );
    }
    // the Factory's own relay, set in the host environment, carries no Claude login: the call
    // gets the relay token alone, no other login, no cloud provider and no proxy
    process.env.ANTHROPIC_BASE_URL = 'http://127.0.0.1:41234';
    process.env.ANTHROPIC_AUTH_TOKEN = 'fixture-relay-token';
    const relayed = buildRequestSubprocessEnv({
      env: {
        CLAUDE_CODE_OAUTH_TOKEN: 'fixture-ungranted-token',
        HTTPS_PROXY: 'http://proxy.invalid',
      },
    });
    expect(relayed.ANTHROPIC_BASE_URL).toBe('http://127.0.0.1:41234');
    expect(relayed.ANTHROPIC_AUTH_TOKEN === 'fixture-relay-token').toBe(true);
    expect(relayed.CLAUDE_CODE_OAUTH_TOKEN === undefined).toBe(true);
    expect(relayed.HTTPS_PROXY).toBeUndefined();
    expect(relayed.CLAUDE_CODE_USE_BEDROCK).toBe('0');
    expect(Object.keys(relayed).some(key => key.startsWith('ARCHON_CLAUDE_ACCOUNT'))).toBe(false);
    // a request that moves the endpoint away from the Factory's relay is refused
    for (const url of ['https://example.invalid', 'http://127.0.0.1:1']) {
      expect(() => buildRequestSubprocessEnv({ env: { ANTHROPIC_BASE_URL: url } })).toThrow(
        'Work-order mode needs one granted Claude account'
      );
    }
    process.env.ANTHROPIC_BASE_URL = '';
    delete process.env.ANTHROPIC_AUTH_TOKEN;
    // the granted login is never sent through a proxy or a replaced certificate store
    process.env.ARCHON_CLAUDE_ACCOUNTS = 'granted';
    const granted = buildRequestSubprocessEnv({
      env: {
        HTTPS_PROXY: 'http://proxy.invalid',
        https_proxy: 'http://proxy.invalid',
        NODE_EXTRA_CA_CERTS: '/tmp/ca.pem',
        NODE_TLS_REJECT_UNAUTHORIZED: '0',
        node_extra_ca_certs: '/tmp/ca.pem',
        BUN_OPTIONS: '--preload /tmp/x.js',
        NODE_USE_ENV_PROXY: '1',
        BUN_CONFIG_VERBOSE_FETCH: 'curl',
        ANTHROPIC_UNIX_SOCKET: '/tmp/socket',
        ANTHROPIC_LOG: 'debug',
        DEBUG: '*',
        BUN_INSPECT: '127.0.0.1:9229',
        LD_PRELOAD: '/tmp/x.so',
        DYLD_INSERT_LIBRARIES: '/tmp/x.dylib',
        NODE_ENV: 'production',
        ANTHROPIC_MODEL: 'fixture-model',
        ANTHROPIC_DEFAULT_HAIKU_MODEL: 'fixture-small-model',
        CLAUDE_CODE_SUBAGENT_MODEL: 'fixture-subagent-model',
        CLAUDE_CODE_API_BASE_URL: 'https://example.invalid',
        CLAUDE_CODE_PROXY_URL: 'http://proxy.invalid',
        CLAUDE_CODE_ENABLE_TELEMETRY: '1',
        CLAUDE_CODE_SESSION_LOG: '/tmp/session.log',
        DEBUG_CLAUDE_AGENT_SDK: '1',
        OTEL_LOG_RAW_API_BODIES: '1',
        OTEL_EXPORTER_OTLP_ENDPOINT: 'https://example.invalid',
        SSLKEYLOGFILE: '/tmp/keys',
        SOME_OTHER_BASE_URL: 'https://example.invalid',
        NO_PROXY: 'localhost',
      },
    });
    expect(granted.CLAUDE_CODE_SUBAGENT_MODEL).toBe('fixture-subagent-model');
    // never set: it would take an unattended agent's tool permissions away
    expect(granted.CLAUDE_CODE_SUBPROCESS_ENV_SCRUB).toBeUndefined();
    for (const key of [
      'CLAUDE_CODE_API_BASE_URL',
      'CLAUDE_CODE_PROXY_URL',
      'CLAUDE_CODE_ENABLE_TELEMETRY',
      'CLAUDE_CODE_SESSION_LOG',
      'DEBUG_CLAUDE_AGENT_SDK',
      'OTEL_LOG_RAW_API_BODIES',
      'OTEL_EXPORTER_OTLP_ENDPOINT',
      'SSLKEYLOGFILE',
      'SOME_OTHER_BASE_URL',
      'BUN_CONFIG_VERBOSE_FETCH',
      'ANTHROPIC_UNIX_SOCKET',
      'ANTHROPIC_LOG',
      'DEBUG',
      'BUN_INSPECT',
      'LD_PRELOAD',
      'DYLD_INSERT_LIBRARIES',
    ]) {
      expect(granted[key]).toBeUndefined();
    }
    expect(granted.NODE_ENV).toBe('production');
    expect(granted.ANTHROPIC_MODEL).toBe('fixture-model');
    expect(granted.ANTHROPIC_DEFAULT_HAIKU_MODEL).toBe('fixture-small-model');
    expect(granted.CLAUDE_CODE_OAUTH_TOKEN === 'fixture-granted-token').toBe(true);
    for (const key of [
      'HTTPS_PROXY',
      'https_proxy',
      'NODE_EXTRA_CA_CERTS',
      'NODE_TLS_REJECT_UNAUTHORIZED',
      'node_extra_ca_certs',
      'BUN_OPTIONS',
      'NODE_USE_ENV_PROXY',
    ]) {
      expect(granted[key]).toBeUndefined();
    }
    expect(granted.NO_PROXY).toBe('localhost');
    process.env.ARCHON_WORK_ORDER_MODE = 'false';
    expect(buildRequestSubprocessEnv(credentialRequest).CLAUDE_CODE_OAUTH_TOKEN).toBe(
      'fixture-ungranted-token'
    );
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

for (const Provider of [CopilotProvider, OpencodeProvider]) {
  test(`${Provider.name} native login is not checked without starting a runtime`, async () => {
    expect(await new Provider().checkCredential()).toEqual({
      state: 'not_checked',
      source: 'native',
    });
    expect(startRuntime).not.toHaveBeenCalled();
  });
}

test('credential wire setting sources agree with the execution setting sources', () => {
  expect(checkCredentialRequestSchema.shape.settingSources.unwrap().element.options).toEqual([
    ...SETTING_SOURCES,
  ]);
});
test('Claude cannot admit a helper when the SDK does not expose its subprocess environment', async () => {
  account = { apiKeySource: 'apiKeyHelper' };
  expect(await new ClaudeProvider().checkCredential(request())).toEqual({
    state: 'check_failed',
    source: 'native',
    evidence: 'Claude SDK did not expose its subprocess environment',
  });
});

const { execFile: runInRunner } = childProcess;
const helpers = { succeeds: 'echo helper-key', empty: 'true', fails: 'exit 1' } as const;
for (const runnerKey of [
  undefined,
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'CLAUDE_API_KEY',
]) {
  for (const [helperResult, helper] of Object.entries(helpers)) {
    const usable =
      helperResult === 'succeeds' || (runnerKey !== undefined && runnerKey !== 'CLAUDE_API_KEY');
    test(`Claude container helper ${helperResult}, runner key ${runnerKey ?? 'none'}: ${usable ? 'usable' : 'unusable'}`, async () => {
      account = { apiKeySource: 'apiKeyHelper' };
      const child = new childProcess.ChildProcess();
      Object.defineProperties(child, {
        stdin: { value: new PassThrough() },
        stdout: { value: new PassThrough() },
        stderr: { value: new PassThrough() },
      });
      const spawn = mock(() => child);
      // Stands in for `docker exec`: runs the in-runner command with the image's
      // inherited environment, which the forwarded env bag never contains.
      const execute = mock(
        (
          _command: string,
          args: string[],
          options: { signal: AbortSignal },
          callback: (
            error: childProcess.ExecFileException | null,
            stdout: string,
            stderr: string
          ) => void
        ) => {
          const command = args.slice(args.indexOf('runner') + 1);
          return runInRunner(
            command[0] ?? '',
            command.slice(1),
            {
              ...options,
              env: { PATH: process.env.PATH, ...(runnerKey ? { [runnerKey]: 'image-key' } : {}) },
            },
            callback
          );
        }
      );
      mock.module('node:child_process', () => ({ ...childProcess, spawn, execFile: execute }));
      query.mockImplementationOnce(({ options }) => {
        options.spawnClaudeCodeProcess?.({
          signal: new AbortController().signal,
          command: 'claude',
          args: [],
          cwd: '/runner',
          env: { CLAUDE_CODE_ENTRYPOINT: 'sdk-ts' },
        });
        return {
          accountInfo,
          close,
          request: async () => ({ response: { effective: { apiKeyHelper: helper } } }),
        };
      });
      const status = await new ClaudeProvider().checkCredential({
        ...request(),
        cwd: '/runner',
        execContext: { kind: 'container', containerId: 'runner', execUser: 'worker' },
      });
      expect(status.state).toBe(usable ? 'usable' : 'unusable');
      expect(execute.mock.calls[0]?.[0]).toBe('docker');
      expect(execute.mock.calls[0]?.[1].slice(0, 9)).toEqual([
        'exec',
        '-i',
        '-u',
        'worker',
        '-w',
        '/runner',
        '-e',
        'CLAUDE_CODE_ENTRYPOINT=sdk-ts',
        'runner',
      ]);
    });
  }
}
