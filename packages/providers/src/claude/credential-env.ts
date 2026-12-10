import {
  isExecutableSelectorKey,
  parseWorkOrderMode,
  trustedHostEnv,
} from '@archon/paths/work-order-env';
import { buildProviderSubprocessEnv } from '@archon/provider-contract';
import type { ProviderCredentialKey } from '@archon/provider-contract';
import type { SendQueryOptions } from '../types';
import { ClassifiedProviderError } from '../shared/failure';

const OAUTH_TOKEN = 'CLAUDE_CODE_OAUTH_TOKEN';
const HOST_MANAGED = 'CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST';
// The Factory's own relay listens on the build host's loopback only.
const FACTORY_RELAY_URL = /^http:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}$/;
// Settings that could route a work-order call through another endpoint or let a third party read
// its traffic. Work-order mode takes none of them from anywhere: the Factory sets none.
const TRANSPORT_OVERRIDES = [
  'NODE_EXTRA_CA_CERTS',
  'NODE_TLS_REJECT_UNAUTHORIZED',
  'NODE_OPTIONS',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  'NODE_USE_ENV_PROXY',
  'BUN_OPTIONS',
];

type FactoryBinding =
  | { kind: 'grant'; token: string }
  | { kind: 'relay'; url: string; token: string };

/** Env inputs that can authenticate Claude Code; a bound credential replaces them all. */
export const COMPETING_AUTH_KEYS = [
  'ANTHROPIC_API_KEY',
  'CLAUDE_API_KEY',
  OAUTH_TOKEN,
  'ANTHROPIC_AUTH_TOKEN',
  'ANTHROPIC_CUSTOM_HEADERS',
  'CLAUDE_CODE_API_KEY_HELPER_FD',
  'CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR',
] as const satisfies readonly ProviderCredentialKey[];
/** Env selectors that route Claude Code to a cloud backend; a bound credential sets them to '0'. */
export const CLOUD_SELECTOR_KEYS = [
  'CLAUDE_CODE_USE_BEDROCK',
  'CLAUDE_CODE_USE_VERTEX',
  'CLAUDE_CODE_USE_FOUNDRY',
  'CLAUDE_CODE_USE_MANTLE',
  'CLAUDE_CODE_USE_ANTHROPIC_AWS',
  'CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD',
] as const satisfies readonly ProviderCredentialKey[];

export function deliveredClaudeCredential(
  options: SendQueryOptions | undefined
): string | undefined {
  return [OAUTH_TOKEN, 'ANTHROPIC_API_KEY', 'CLAUDE_API_KEY'].find(
    key => options?.userCredentialEnvKeys?.includes(key) && options.env?.[key]
  );
}

function factoryBinding(
  options: SendQueryOptions | undefined,
  env: NodeJS.ProcessEnv,
  delivered: string | undefined
): FactoryBinding | undefined {
  // Squeeze and the Factory launcher have already narrowed the pool to one login. The mode,
  // the granted account and the relay are read from the host environment as it stood before
  // a repository's `.archon/.env` loaded, never from that layer or the request.
  const host = trustedHostEnv();
  let workOrderMode: boolean;
  try {
    workOrderMode = parseWorkOrderMode(host.ARCHON_WORK_ORDER_MODE);
  } catch {
    throw new ClassifiedProviderError('misconfigured', 'Invalid host work-order mode');
  }
  if (!workOrderMode) return;
  if (options?.execContext?.kind === 'container') {
    throw new ClassifiedProviderError('misconfigured', 'Expected one host Claude grant account');
  }
  if (delivered) {
    throw new ClassifiedProviderError(
      'misconfigured',
      'Conflicting Claude grant credential or endpoint'
    );
  }
  const grantedAccounts = host.ARCHON_CLAUDE_ACCOUNTS;
  if (grantedAccounts === undefined) {
    // A Factory call routed to its own relay carries no Claude login. Only the relay the Factory
    // itself set in the host environment counts: an endpoint from anywhere else (a repository's
    // config env, a workflow) never stands in for the granted login.
    const url = host.ANTHROPIC_BASE_URL?.trim() ?? '';
    const token = host.ANTHROPIC_AUTH_TOKEN?.trim() ?? '';
    if (FACTORY_RELAY_URL.test(url) && token && (env.ANTHROPIC_BASE_URL?.trim() ?? '') === url) {
      return { kind: 'relay', url, token };
    }
    throw new ClassifiedProviderError(
      'misconfigured',
      'Work-order mode needs one granted Claude account'
    );
  }
  const account = grantedAccounts.trim();
  if (!/^[a-z0-9_]+$/i.test(account)) {
    throw new ClassifiedProviderError('misconfigured', 'Expected one host Claude grant account');
  }
  if (env.ANTHROPIC_BASE_URL?.trim()) {
    throw new ClassifiedProviderError(
      'misconfigured',
      'Conflicting Claude grant credential or endpoint'
    );
  }
  const token = host[`ARCHON_CLAUDE_ACCOUNT_${account.toUpperCase()}_TOKEN`]?.trim();
  if (!token) {
    throw new ClassifiedProviderError(
      'misconfigured',
      'Claude grant account credential is missing'
    );
  }
  return { kind: 'grant', token };
}

function bindCredential(env: NodeJS.ProcessEnv, key: string, value: string | undefined): void {
  for (const key of COMPETING_AUTH_KEYS) delete env[key];
  env[key === 'CLAUDE_API_KEY' ? 'ANTHROPIC_API_KEY' : key] = value;
  for (const key of CLOUD_SELECTOR_KEYS) env[key] = '0';
  // Native settings env otherwise overwrites the delivered identity.
  env[HOST_MANAGED] = '1';
}

// The only ANTHROPIC_* settings a work-order call keeps: the models the Factory names. The
// endpoint and token it binds itself afterwards. Anything else (a socket, a log level, headers)
// could reroute the call or print its credential.
const KEPT_ANTHROPIC = /^ANTHROPIC_(MODEL|SMALL_FAST_MODEL|DEFAULT_[A-Z0-9_]+_MODEL)$/;
// Runtime switches that print requests (and so their Authorization header) or change how the
// runtime loads code or connects.
// The Claude CLI needs none of the Bun or Node runtime switches, and none of the dynamic loader's.
const RUNTIME_PREFIXES = ['BUN_', 'NODE_', 'LD_', 'DYLD_'];
const RUNTIME_KEYS = ['DEBUG', 'CLAUDE_DEBUG', 'SSLKEYLOGFILE'];
const KEPT_RUNTIME = ['NODE_ENV'];
// Debug, telemetry and exporter switches: they print requests or send prompts and replies out.
const OBSERVABILITY_PREFIXES = ['DEBUG_', 'OTEL_'];
// The only CLAUDE_CODE_* settings a work-order call takes from its environment: the ones the
// Factory sets. Every other one (a proxy, an OAuth or API address, a session log, telemetry,
// debug) is dropped, including ones nobody has listed yet. The provider binds its own after this.
const KEPT_CLAUDE_CODE = ['CLAUDE_CODE_SUBAGENT_MODEL', 'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC'];

/** A work-order call keeps no other stored login, no proxy or certificate override, no other
 * endpoint, socket or log switch, no telemetry, and no runtime switch that prints its requests. */
function scrubForWorkOrder(env: NodeJS.ProcessEnv): void {
  for (const key of Object.keys(env)) {
    const lower = key.toLowerCase();
    const upper = key.toUpperCase();
    if (
      key === 'ARCHON_CLAUDE_ACCOUNTS' ||
      key.startsWith('ARCHON_CLAUDE_ACCOUNT_') ||
      (lower.endsWith('_proxy') && lower !== 'no_proxy') ||
      upper.endsWith('_BASE_URL') ||
      TRANSPORT_OVERRIDES.includes(upper) ||
      (upper.startsWith('ANTHROPIC_') && !KEPT_ANTHROPIC.test(upper)) ||
      (upper.startsWith('CLAUDE_CODE_') && !KEPT_CLAUDE_CODE.includes(upper)) ||
      (RUNTIME_PREFIXES.some(prefix => upper.startsWith(prefix)) &&
        !KEPT_RUNTIME.includes(upper)) ||
      OBSERVABILITY_PREFIXES.some(prefix => upper.startsWith(prefix)) ||
      RUNTIME_KEYS.includes(upper)
    ) {
      delete env[key];
    }
  }
  // The executable pins and Claude Code's config, secure-storage and remote-tools locations
  // come from the launcher alone: a config directory holds settings whose hooks run with the
  // bound login. A request may neither set nor change them.
  const host = trustedHostEnv();
  for (const key of Object.keys(env)) if (isExecutableSelectorKey(key)) delete env[key];
  for (const [key, value] of Object.entries(host)) {
    if (value !== undefined && isExecutableSelectorKey(key)) env[key] = value;
  }
}

export function buildClaudeSubprocessEnv(options: SendQueryOptions | undefined): NodeJS.ProcessEnv {
  const env = buildProviderSubprocessEnv(options);
  const delivered = deliveredClaudeCredential(options);
  const binding = factoryBinding(options, env, delivered);
  if (binding) {
    scrubForWorkOrder(env);
    if (binding.kind === 'grant') {
      delete env.ANTHROPIC_BASE_URL;
      bindCredential(env, OAUTH_TOKEN, binding.token);
    } else {
      bindCredential(env, 'ANTHROPIC_AUTH_TOKEN', binding.token);
      env.ANTHROPIC_BASE_URL = binding.url;
    }
    // CLAUDE_CODE_SUBPROCESS_ENV_SCRUB is deliberately not set: it resets the run's permission
    // mode, so an unattended agent could run no command and edit no file (4fb0d80a0). What the
    // agent's commands print is redacted against the bound login instead (provider.ts).
  } else if (delivered) {
    bindCredential(env, delivered, options?.env?.[delivered]);
  } else if (env.CLAUDE_API_KEY && !env.ANTHROPIC_API_KEY && !env[OAUTH_TOKEN]) {
    env.ANTHROPIC_API_KEY = env.CLAUDE_API_KEY;
  }
  return env;
}

export function managedClaudeSettings(env: NodeJS.ProcessEnv): { apiKeyHelper: '' } | undefined {
  return env[HOST_MANAGED] === '1' ? { apiKeyHelper: '' } : undefined;
}
