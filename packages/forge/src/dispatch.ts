import { z } from 'zod';
import {
  forgeAuditResponse,
  forgeOperationAuditSchema,
  forgeRequestSchema,
  forgeResponseSchema,
  isMutationRequest,
  mutationTarget,
  mutationAttempt,
  PR_VIEW_ANY_STATE,
  RESOLVE_SUBJECT,
  temporaryErrorKinds,
  type ForgeAccessRefusalKind,
  type ForgeError,
  type ForgeMutationRequest,
  type ForgeRequest,
  type ForgeResponse,
  type PluginMetadata,
} from './operations';
import type { PrRef, RepoRef } from './identity';
import type { ForgePrRecord } from './lifecycle';
import {
  discoverPlugins,
  PluginDiscoveryError,
  type DiscoveredPlugin,
  type PluginDiscovery,
  type SourcePlugin,
} from './discovery';
import { ForgeConfigError, normalizeHost, type ForgePluginConfig } from './plugin-config';
import { runPluginProcess, type PluginProcessResult } from './plugin-process';
export { FORGE_PLUGIN_TIMEOUT_MS } from './plugin-process';
import { selectCredential } from './credentials';
import { GH_DOTCOM_TOKEN_KEYS } from '@archon/paths/github-token-env';
import { parseWorkOrderMode } from '@archon/paths/work-order-env';
import { parseRemoteUrl } from './remote-url';
import {
  httpsDefaultPortRemoteHost,
  matchesForgeOperationResponse,
  mismatchedResultField,
  storedBody,
} from './response-match';

export type ForgeOperationAudit = z.infer<typeof forgeOperationAuditSchema>;
export interface ForgeDispatchResult {
  response: ForgeResponse;
  plugin: Pick<PluginMetadata, 'name' | 'version'> | null;
  audit: ForgeOperationAudit;
  credentialSource?: string;
}

/**
 * A dispatch-level failure.
 *
 * `outcome` says whether the plugin could have written anything before the failure:
 * `refused` only where nothing ran, `outcome_unknown` once a process was launched
 * and its result was lost. A reader may never widen that in the other direction.
 */
function errorResponse(
  request: ForgeRequest,
  error: ForgeError,
  outcome: 'refused' | 'outcome_unknown' = 'refused'
): ForgeResponse {
  return {
    operationId: request.operationId,
    ok: false,
    error,
    ...(isMutationRequest(request)
      ? {
          mutation: {
            op: request.op,
            target: mutationTarget(request),
            outcome,
            ...mutationAttempt(request),
          },
        }
      : {}),
  };
}

function requestRepo(request: Exclude<ForgeRequest, { op: 'resolve' }>): RepoRef {
  if ('repo' in request) return request.repo;
  if (request.op === 'pr.view')
    return request.selector.kind === 'head' ? request.selector.repo : request.selector.ref.repo;
  if ('subject' in request) return request.subject.ref.repo;
  return request.ref.repo;
}

function requestTarget(
  request: ForgeRequest,
  response?: ForgeResponse
): ForgeOperationAudit['target'] {
  if ('repo' in request) return request.repo;
  if (request.op === 'pr.view')
    return request.selector.kind === 'head' ? request.selector.repo : request.selector.ref;
  if ('subject' in request) return request.subject.ref;
  if (request.op !== 'resolve') return request.ref;
  if (
    response?.ok &&
    response.result.op === 'resolve' &&
    response.result.value.kind === 'resolved'
  ) {
    return response.result.value.repo;
  }
  return null;
}

function remoteHost(remote: string | null): string | undefined {
  if (!remote || /^[./~]|^[A-Za-z]:[\\/]/.test(remote)) return undefined;
  try {
    const scp = /^(?:[^@\s]+@)?([^:/\s]+):.+$/.exec(remote);
    if (scp && !remote.includes('://')) return normalizeHost(scp[1]);
    const { url, host } = parseRemoteUrl(remote.trim());
    if (!['http:', 'https:', 'ssh:', 'git:'].includes(url.protocol)) return undefined;
    return normalizeHost(host);
  } catch {
    return undefined;
  }
}

function selectHost(discovery: PluginDiscovery, request: ForgeRequest, host: string): string {
  if (request.op !== 'resolve') return repoClaim(requestRepo(request), host);
  return request.remote === null ? host : remotePluginHost(discovery, request.remote, host);
}

/** The claim whose plugin serves `repo`, whose own host is `host`. */
function repoClaim(repo: RepoRef, host: string): string {
  return repo.hostClaim ? host.slice(0, -4) : host;
}

/** The claim whose plugin serves `remote`, whose own host is `host`: what `resolve` selects. */
function remotePluginHost(discovery: PluginDiscovery, remote: string, host: string): string {
  if (!discovery.byHost.has(host)) return httpsDefaultPortRemoteHost(remote) ?? host;
  return host;
}

function retainHostClaim(response: ForgeResponse, host: string, claim: string): ForgeResponse {
  if (!response.ok || response.result.op !== 'resolve' || response.result.value.kind !== 'resolved')
    return response;
  const value = response.result.value;
  return {
    ...response,
    result: {
      op: 'resolve',
      value: {
        ...value,
        repo: {
          ...value.repo,
          host: normalizeHost(value.repo.host) === host ? value.repo.host : host,
          hostClaim: host === claim ? undefined : true,
        },
      },
    },
  };
}

function discoveryFailure(error: unknown): ForgeError {
  if (error instanceof ForgeConfigError) return { kind: 'process_failed', message: error.message };
  return error instanceof PluginDiscoveryError
    ? { kind: error.kind, message: error.message }
    : { kind: 'process_failed', message: 'forge plugin discovery failed' };
}

interface DispatchOptions {
  config?: ForgePluginConfig;
  env?: NodeJS.ProcessEnv;
  credentialEnv?: NodeJS.ProcessEnv;
  /**
   * `credentialEnv` is a run environment Archon resolved, so a GitHub App refresh runs the
   * `gh` shim on its PATH with its App markers. By default the refresh runs in `env`: a
   * caller such as `archon forge` layers the repository's `.archon/.env` into
   * `credentialEnv`, and that layer must not pick the executable or the App's port.
   */
  appRefreshInCredentialEnv?: boolean;
  discovery?: PluginDiscovery;
  /** Passed to `discoverPlugins`; the host owns where installed plugins live. */
  pluginsDir?: string;
  /** Passed to `discoverPlugins`; set only by a host running from source. */
  sourcePlugins?: readonly SourcePlugin[];
  timeoutMs?: number;
  maxOutputBytes?: number;
  signal?: AbortSignal;
  /** How the host waits between repeats of a read; tests replace it so they do not sleep. */
  sleep?: (ms: number) => Promise<unknown>;
  /**
   * In work-order mode, why the calling run may not merge `pr` (the pull request as the
   * forge reports it), or undefined when it is the run's own. The host answers from what
   * it recorded for the run, never from the request or the caller's environment. Absent,
   * work-order mode merges nothing.
   */
  ownPullRequest?: (pr: ForgePrRecord) => Promise<string | undefined>;
}

interface Dispatched {
  response: ForgeResponse;
  retries?: number;
  plugin: ForgeDispatchResult['plugin'];
  credentialSource?: string;
}

/** The hosts one dispatch reads: the repository's own, and the claim that selected its plugin. */
interface DispatchHosts {
  repository: string;
  selected: string;
}

type OperationCredential = Awaited<ReturnType<typeof selectCredential>>;

export async function dispatchForge(
  input: ForgeRequest,
  options: DispatchOptions = {}
): Promise<ForgeDispatchResult> {
  const started = performance.now();
  const request = forgeRequestSchema.parse(input);
  const { response, plugin, credentialSource, retries = 0 } = await dispatch(request, options);
  return {
    ...finish(request, plugin, named(request, response, retries), retries, started),
    ...(credentialSource ? { credentialSource } : {}),
  };
}

function workOrderModeFlag(env: NodeJS.ProcessEnv | undefined): boolean {
  return parseWorkOrderMode(env?.ARCHON_WORK_ORDER_MODE);
}

/**
 * What work-order mode lets each forge operation do. `allow` and `deny` are unconditional;
 * the others allow the operation only on one kind of target:
 * - `pr-subject`: the subject is a pull request, never an issue.
 * - `own-repo`: the repository is the run's own (`ARCHON_RUN_REPOSITORY`); absent, empty or
 *   unreadable denies.
 * - `plugin-proves-pr`: the request names a pull-request ref but cannot carry its kind, so
 *   the plugin must prove the number is a pull request before it writes.
 * - `own-pr`: the pull request is the calling run's own. The host reads it through the same
 *   plugin first, and `ownPullRequest` decides from the run's record.
 */
type WorkOrderPolicy = 'allow' | 'deny' | 'pr-subject' | 'own-repo' | 'plugin-proves-pr' | 'own-pr';

/**
 * Every forge operation's work-order policy, an allow-list: an operation upstream adds is a
 * compile error here until someone decides it. Allowed are the operations the SDLC pack runs
 * in work-order mode (`.archon/workflows/sdlc/.shared/forge-check.ts`
 * `WORK_ORDER_FORGE_OPERATIONS`, `.shared/merge.ts` `MERGE_QUEUE_WORK_ORDER_FORGE_OPERATIONS`)
 * and reads that touch no issue or review thread. Work-order agents build, open and merge
 * their own pull requests; they never read or write issues, labels, review threads or
 * reviews, and never edit a pull request's description.
 */
export const WORK_ORDER_POLICY = {
  resolve: 'allow',
  'actor.self': 'allow',
  'checks.state': 'allow',
  'checks.commit': 'allow',
  'checks.logs': 'allow',
  'checks.rerun': 'allow',
  'pr.view': 'allow',
  'pr.head': 'allow',
  'pr.files': 'allow',
  'pr.merge-state': 'allow',
  'pr.create': 'allow',
  'pr.ready': 'allow',
  'pr.draft': 'allow',
  // A work-order agent merges only the pull request its own run opened.
  'pr.merge': 'own-pr',
  // The merge queue reads the review verdict comment on the pull request it gates.
  'workitem.comments': 'pr-subject',
  // The pack publishes its review verdict with the legacy pull-request form
  // (`.shared/pr.ts` `upsertComment`). The form carries only a number, and GitHub serves
  // issue and pull-request comments from one endpoint, so the host alone cannot tell an
  // issue number from a pull request. The GitHub plugin reads the item and refuses an issue
  // before writing (`adapters/src/forge/github/comments.ts`); a plugin that skipped that
  // proof would let this write reach an issue.
  'comment.upsert': 'plugin-proves-pr',
  // A file's text at a commit: only from the repository the run works on.
  'repo.file': 'own-repo',
  // Nothing in the pack closes a pull request or uploads an image.
  'pr.close': 'deny',
  'attachment.put': 'deny',
  'pr.edit-body': 'deny',
  'pr.reviews': 'deny',
  'pr.review.submit': 'deny',
  'pr.threads': 'deny',
  'pr.thread.reply': 'deny',
  'pr.thread.resolve': 'deny',
  'repo.overview': 'deny',
  'repo.labels.list': 'deny',
  'repo.label.ensure': 'deny',
  'workitem.view': 'deny',
  'workitem.list': 'deny',
  'workitem.search': 'deny',
  'workitem.opened': 'deny',
  'workitem.label.added': 'deny',
  'workitem.create': 'deny',
  'workitem.close': 'deny',
  'workitem.edit-body': 'deny',
  'workitem.labels.set': 'deny',
  'workitem.label.add': 'deny',
  'workitem.label.remove': 'deny',
  'workitem.assignee.add': 'deny',
  'workitem.assignee.remove': 'deny',
  'workitem.comment.upsert': 'deny',
} as const satisfies Record<ForgeRequest['op'], WorkOrderPolicy>;

/** Why work-order mode refuses `request`, or undefined when its policy allows it. */
function workOrderDenial(request: ForgeRequest, env: NodeJS.ProcessEnv): string | undefined {
  const policy: WorkOrderPolicy = WORK_ORDER_POLICY[request.op];
  switch (policy) {
    case 'allow':
    case 'plugin-proves-pr':
    // Decided once the plugin is chosen, by reading the pull request (`ownPullRequestDenial`).
    case 'own-pr':
      return undefined;
    case 'deny':
      return `work-order mode forbids forge operation ${request.op}`;
    case 'pr-subject':
      return 'subject' in request && request.subject.kind === 'pr'
        ? undefined
        : `work-order mode allows ${request.op} only on a pull request`;
    case 'own-repo':
      return 'repo' in request && isRunRepository(request.repo, env.ARCHON_RUN_REPOSITORY)
        ? undefined
        : `work-order mode allows ${request.op} only on the run's own repository`;
  }
}

/** Host and path as a remote or a repo ref names them, compared case-insensitively. */
function repositoryKey(host: string, path: string): string {
  const trimmed = path
    .trim()
    .replace(/^\/+|\/+$/g, '')
    .replace(/\.git$/i, '');
  return `${normalizeHost(host)}/${trimmed.toLowerCase()}`;
}

function remoteRepositoryKey(remote: string): string | undefined {
  const scp = /^(?:[^@\s]+@)?([^:/\s]+):(.+)$/.exec(remote);
  if (scp && !remote.includes('://')) return repositoryKey(scp[1], scp[2]);
  try {
    const { url, host, pathname } = parseRemoteUrl(remote.trim());
    if (!['http:', 'https:', 'ssh:', 'git:'].includes(url.protocol)) return undefined;
    return repositoryKey(host, pathname);
  } catch {
    return undefined;
  }
}

/** Whether the git remote `remote` names the repository `repo`, compared as dispatch compares. */
export function remoteNamesRepository(remote: string, repo: RepoRef): boolean {
  return remoteRepositoryKey(remote) === repositoryKey(repo.host, repo.path);
}

function workOrderActive(options: DispatchOptions): boolean {
  try {
    return (
      workOrderModeFlag(options.env ?? process.env) || workOrderModeFlag(options.credentialEnv)
    );
  } catch {
    // `workOrderRefusal` has already refused an unreadable mode; count it as on regardless.
    return true;
  }
}

/**
 * Why work-order mode refuses an `own-pr` operation on `ref`, or undefined when the pull
 * request is the calling run's own. The pull request is read through the same plugin and
 * credential the operation would use, so the facts are the forge's, not the request's: its
 * head must be a branch of the repository it merges into (never a fork), and
 * `ownPullRequest` must accept it from the run's record.
 */
async function ownPullRequestDenial(
  operationId: string,
  ref: PrRef,
  plugin: DiscoveredPlugin,
  run: (operation: ForgeRequest) => Promise<ForgeResponse>,
  options: DispatchOptions
): Promise<string | undefined> {
  const number = String(ref.number);
  const refuse = (why: string): string =>
    `work-order mode allows this only on the run's own pull request; ${why}`;
  if (options.ownPullRequest === undefined) {
    return refuse('this host cannot tell which pull request that is');
  }
  const view: ForgeRequest = {
    operationId: `${operationId}.own-pr`,
    op: 'pr.view',
    selector: { kind: 'number', ref },
  };
  if (refuseBeforeRun(view, plugin.metadata)) {
    return refuse(`the forge plugin cannot read pull request ${number}`);
  }
  const response = await run(view);
  if (!response.ok || response.result.op !== 'pr.view' || response.result.value === null) {
    return refuse(`pull request ${number} could not be read`);
  }
  const { pr } = response.result.value;
  const want = repositoryKey(ref.repo.host, ref.repo.path);
  if (pr.number !== ref.number || repositoryKey(pr.repo.host, pr.repo.path) !== want) {
    return refuse(`the forge answered for another pull request than ${number}`);
  }
  if (pr.head_repo === null || repositoryKey(pr.head_repo.host, pr.head_repo.path) !== want) {
    return refuse(`pull request ${number}'s head branch is in another repository`);
  }
  const denial = await options.ownPullRequest(pr);
  return denial === undefined ? undefined : refuse(denial);
}

/**
 * Whether `repo` is the repository `ARCHON_RUN_REPOSITORY` (JSON, see
 * `@archon/workflows` `runRepositorySourceSchema`) names. Absent, empty, `null` or
 * unreadable names none.
 */
function isRunRepository(repo: RepoRef, raw: string | undefined): boolean {
  if (raw === undefined || raw.trim() === '') return false;
  let source: unknown;
  try {
    source = JSON.parse(raw);
  } catch {
    return false;
  }
  if (typeof source !== 'object' || source === null) return false;
  const want = repositoryKey(repo.host, repo.path);
  if ('repo' in source) {
    const named = source.repo as { host?: unknown; path?: unknown } | null;
    return (
      typeof named?.host === 'string' &&
      typeof named.path === 'string' &&
      repositoryKey(named.host, named.path) === want
    );
  }
  if ('remote' in source && typeof source.remote === 'string') {
    return remoteRepositoryKey(source.remote) === want;
  }
  return false;
}

function workOrderRefusal(request: ForgeRequest, options: DispatchOptions): ForgeError | undefined {
  const env = options.env ?? process.env;
  let active: boolean;
  try {
    active = workOrderModeFlag(env) || workOrderModeFlag(options.credentialEnv);
  } catch (error) {
    return {
      kind: 'invalid_request',
      message: error instanceof Error ? error.message : String(error),
    };
  }
  if (!active) return undefined;
  // The run repository is read from the plugin environment, never `credentialEnv`: the
  // CLI layers a repository's `.archon/.env` into that one.
  const denial = workOrderDenial(request, env);
  return denial === undefined ? undefined : { kind: 'authorization', message: denial };
}

async function dispatch(request: ForgeRequest, options: DispatchOptions): Promise<Dispatched> {
  const workOrderError = workOrderRefusal(request, options);
  if (workOrderError) return { response: errorResponse(request, workOrderError), plugin: null };
  const host =
    request.op === 'resolve'
      ? remoteHost(request.remote)
      : normalizeHost(requestRepo(request).host);
  if (request.op === 'resolve' && !host) return { response: noForge(request), plugin: null };
  let discovery: PluginDiscovery;
  try {
    discovery = await discover(options);
  } catch (error) {
    return { response: errorResponse(request, discoveryFailure(error)), plugin: null };
  }
  const repository = host ?? '';
  const hosts: DispatchHosts = { repository, selected: selectHost(discovery, request, repository) };
  const plugin = discovery.byHost.get(hosts.selected);
  if (!plugin) {
    return { response: unclaimedHost(request, discovery, hosts.selected, host), plugin: null };
  }
  const identity = { name: plugin.metadata.name, version: plugin.metadata.version };
  const refusal = refuseBeforeRun(request, plugin.metadata);
  if (refusal) return { response: errorResponse(request, refusal), plugin: identity };
  const credential: OperationCredential =
    request.op === 'resolve'
      ? { kind: 'none' }
      : await pluginCredential(plugin, discovery, hosts.selected, options);
  if (credential.kind === 'failed' || credential.kind === 'missing') {
    return { response: errorResponse(request, credentialFailure(credential)), plugin: identity };
  }
  const selected = credential.kind === 'selected' ? credential : undefined;
  const run = (operation: ForgeRequest): Promise<ForgeResponse> =>
    runOperation(operation, plugin, selected?.token, hosts, options);
  if (WORK_ORDER_POLICY[request.op] === 'own-pr' && workOrderActive(options)) {
    const denial =
      'ref' in request
        ? await ownPullRequestDenial(request.operationId, request.ref, plugin, run, options)
        : `work-order mode allows ${request.op} only on the run's own pull request`;
    if (denial !== undefined) {
      return {
        response: errorResponse(request, { kind: 'authorization', message: denial }),
        plugin: identity,
        credentialSource: selected?.source,
      };
    }
  }
  // A mutation runs once: a temporary failure can arrive after the forge applied it.
  const outcome = isMutationRequest(request)
    ? { response: await run(request) }
    : await retryRead(request, run, options.sleep ?? Bun.sleep);
  return {
    ...outcome,
    plugin: identity,
    credentialSource: selected?.source,
  };
}

/** The waits before each repeat of a read; their count is the number of repeats. */
const READ_RETRY_DELAYS_MS = [1_000, 2_000, 4_000];

/**
 * Run a read, repeating it from its start while it fails with a temporary kind. A read
 * changes nothing, so a repeat is safe. The request type excludes every mutation, so a
 * write cannot be passed here.
 */
async function retryRead(
  read: Exclude<ForgeRequest, ForgeMutationRequest>,
  run: (read: Exclude<ForgeRequest, ForgeMutationRequest>) => Promise<ForgeResponse>,
  sleep: (ms: number) => Promise<unknown>
): Promise<{ response: ForgeResponse; retries: number }> {
  for (let retries = 0; ; retries++) {
    const response = await run(read);
    const delay = READ_RETRY_DELAYS_MS[retries];
    const temporary =
      !response.ok && temporaryErrorKinds.some(kind => kind === response.error.kind);
    if (!temporary || delay === undefined) return { response, retries };
    await sleep(delay);
  }
}

/** A failure names its operation and subject, so its reader knows what it was about. */
function named(request: ForgeRequest, response: ForgeResponse, retries: number): ForgeResponse {
  if (response.ok) return response;
  const target = requestTarget(request);
  const repo = target && ('repo' in target ? target.repo : target);
  const subject = repo
    ? ` on ${repo.host}/${repo.path}${target && 'number' in target ? `#${String(target.number)}` : ''}`
    : '';
  const repeated = retries > 0 ? `, retried ${String(retries)} times` : '';
  return {
    ...response,
    error: {
      ...response.error,
      message: `${response.error.message} (${request.op}${subject}${repeated})`,
    },
  };
}

function noForge(request: ForgeRequest): ForgeResponse {
  return {
    operationId: request.operationId,
    ok: true,
    result: { op: 'resolve', value: { kind: 'none', forge: 'none' } },
  };
}

function unclaimedHost(
  request: ForgeRequest,
  discovery: PluginDiscovery,
  selectedHost: string,
  host: string | undefined
): ForgeResponse {
  if (discovery.unavailable.length > 0) {
    return errorResponse(request, {
      kind: 'process_failed',
      message: `forge discovery could not resolve ${selectedHost}: ${discovery.unavailable.map(error => error.message).join('; ')}`,
    });
  }
  if (request.op === 'resolve') return noForge(request);
  return errorResponse(request, {
    kind: 'no_plugin_for_host',
    message: `no forge plugin claims ${host}`,
  });
}

/** What the plugin's own metadata refuses, decided before any process runs. */
function refuseBeforeRun(request: ForgeRequest, metadata: PluginMetadata): ForgeError | undefined {
  if (!metadata.capabilities.includes(request.op)) {
    return {
      kind: 'unsupported_op',
      message: `plugin ${metadata.name} does not support ${request.op}`,
    };
  }
  if (
    request.op === 'resolve' &&
    request.web === true &&
    !metadata.capabilities.includes(RESOLVE_SUBJECT)
  ) {
    return {
      kind: 'unsupported_op',
      message: `plugin ${metadata.name} does not resolve an issue or pull request URL`,
    };
  }
  if (
    request.op === 'pr.view' &&
    request.selector.kind === 'head' &&
    request.selector.state === 'any' &&
    !metadata.capabilities.includes(PR_VIEW_ANY_STATE)
  ) {
    return {
      kind: 'unsupported_op',
      message: `plugin ${metadata.name} does not support pr.view of a head in any state`,
    };
  }
  if (request.op !== 'pr.merge') return undefined;
  const enforced = metadata.mutationConditions?.['pr.merge'];
  if (
    Object.keys(request.conditions).some(key => !enforced?.some(condition => condition === key))
  ) {
    return {
      kind: 'unsupported_op',
      message: 'Plugin does not enforce the requested merge conditions',
    };
  }
  return undefined;
}

function pluginCredential(
  plugin: DiscoveredPlugin,
  discovery: PluginDiscovery,
  selectedHost: string,
  options: DispatchOptions
): Promise<OperationCredential> {
  const env = options.env ?? process.env;
  const { names, github } = credentialEnvNames(plugin, discovery, selectedHost);
  return selectCredential(
    names,
    github,
    selectedHost,
    options.credentialEnv ?? env,
    env,
    options.appRefreshInCredentialEnv
  );
}

/**
 * The environment variables a plugin's credential is read from: a `token_env` configured
 * under `forge.hosts` or `forge.plugins` replaces the plugin's own list.
 */
function credentialEnvNames(
  plugin: DiscoveredPlugin,
  discovery: PluginDiscovery,
  selectedHost: string
): { names: readonly string[]; override?: string; github: boolean } {
  const metadata = plugin.metadata;
  const override =
    discovery.hostConfig.get(selectedHost)?.token_env ??
    discovery.pluginTokenEnv.get(metadata.name);
  if (override) return { names: [override], override, github: false };
  const github =
    metadata.forge === 'github' &&
    metadata.token_env.length > 0 &&
    metadata.token_env.every(name => GH_DOTCOM_TOKEN_KEYS.some(key => key === name));
  return { names: github ? GH_DOTCOM_TOKEN_KEYS : metadata.token_env, github };
}

function credentialFailure(
  credential: Extract<OperationCredential, { kind: 'missing' | 'failed' }>
): ForgeError {
  return {
    kind: credential.kind === 'failed' ? 'process_failed' : 'no_credential',
    message: credential.message,
  };
}

/** The one discovery every dispatch and preflight path runs, so they load the same plugins. */
function discover(options: DispatchOptions): Promise<PluginDiscovery> | PluginDiscovery {
  return (
    options.discovery ??
    discoverPlugins({
      config: options.config,
      env: options.env,
      pluginsDir: options.pluginsDir,
      sourcePlugins: options.sourcePlugins,
      timeoutMs: options.timeoutMs,
      maxOutputBytes: options.maxOutputBytes,
    })
  );
}

/** What a preflight learns about one forge: the plugin that serves it, or why a run cannot use it. */
export type ForgeAccessCheck =
  | {
      ok: true;
      host: string;
      plugin: NonNullable<ForgeDispatchResult['plugin']>;
      credentialSource?: string;
    }
  | { ok: false; error: ForgeError; unsupported?: string[]; remedy?: string };

/**
 * A head no pull request uses: the read asks for its pull request, which the forge answers
 * with none when the credential may read the repository's pull requests.
 */
const ACCESS_READ_HEAD = 'archon-forge-check';

/**
 * Whether a forge operation could start: a plugin claims the forge, it advertises every
 * capability in `operations`, its credential resolves, and the forge accepts that
 * credential for the repository. The forge is `host`, `repo`'s host, or the plugin a
 * `resolve` of `remote` selects. A `remote` or `repo` check whose plugin advertises `pr.view`
 * then makes one read, a `pr.view` by head (after a `resolve` of a remote to its
 * repository), so a rejected or blind credential is refused. The read lists pull requests,
 * so on GitHub it needs pull-request read on the repository: a credential without it is
 * refused, even when the run's own operations would not need it. Without `pr.view` the
 * check stops after the credential resolves. A `host` check names no repository and runs no plugin operation.
 * No check proves what the credential may write. A refusal the operator can fix carries
 * their next step.
 */
export async function checkForgeAccess(
  request: { host?: string; remote?: string; repo?: RepoRef; operations: readonly string[] },
  options: DispatchOptions = {}
): Promise<ForgeAccessCheck> {
  const own = accessHost(request);
  if (!own) {
    // The remote is not echoed: its URL can carry a credential in its userinfo.
    return refused({ kind: 'no_plugin_for_host', message: 'the remote names no forge host' });
  }
  let discovery: PluginDiscovery;
  try {
    discovery = await discover(options);
  } catch (error) {
    return { ok: false, error: discoveryFailure(error) };
  }
  const host = accessClaim(discovery, request, own);
  const plugin = discovery.byHost.get(host);
  if (!plugin) {
    const unavailable = discovery.unavailable.map(error => error.message).join('; ');
    return unavailable
      ? {
          ok: false,
          error: {
            kind: 'process_failed',
            message: `forge discovery could not resolve ${host}: ${unavailable}`,
          },
        }
      : refused({ kind: 'no_plugin_for_host', message: `no forge plugin claims ${host}` });
  }
  const { name, version, capabilities } = plugin.metadata;
  const unsupported = request.operations.filter(operation => !capabilities.includes(operation));
  if (unsupported.length > 0) {
    return {
      ...refused(
        {
          kind: 'unsupported_op',
          message: `plugin ${name} ${version} does not support ${unsupported.join(', ')}`,
        },
        plugin
      ),
      unsupported,
    };
  }
  const credential = await pluginCredential(plugin, discovery, host, options);
  if (credential.kind === 'failed') return { ok: false, error: credentialFailure(credential) };
  if (credential.kind === 'missing') {
    return refused(
      { kind: 'no_credential', message: credential.message },
      plugin,
      credentialEnvNames(plugin, discovery, host).override
    );
  }
  const passed = {
    ok: true as const,
    host,
    plugin: { name, version },
    ...(credential.kind === 'selected' ? { credentialSource: credential.source } : {}),
  };
  // A `host` check names no repository, and a plugin without `pr.view` has no read to
  // serve: both stop at the credential.
  if (request.host !== undefined || !capabilities.includes('pr.view')) return passed;
  return readRepository(request, passed, { ...options, discovery });
}

/**
 * The check's one read: a `pr.view` by head of the repository, which a `remote` names
 * through a `resolve`. The forge's own read path runs it, so its retries and response
 * checks are those of every forge read.
 */
async function readRepository(
  request: { remote?: string; repo?: RepoRef },
  passed: Extract<ForgeAccessCheck, { ok: true }>,
  options: DispatchOptions
): Promise<ForgeAccessCheck> {
  let repo = request.repo;
  if (repo === undefined) {
    const { response } = await dispatch(
      { operationId: crypto.randomUUID(), op: 'resolve', remote: request.remote ?? null },
      options
    );
    if (!response.ok) return { ok: false, error: response.error };
    if (response.result.op !== 'resolve' || response.result.value.kind !== 'resolved') {
      return refused({
        kind: 'no_plugin_for_host',
        message: 'the remote names no forge repository',
      });
    }
    repo = response.result.value.repo;
  }
  const read: ForgeRequest = {
    operationId: crypto.randomUUID(),
    op: 'pr.view',
    selector: { kind: 'head', repo, headRepo: repo, head: ACCESS_READ_HEAD },
  };
  const { response, retries = 0 } = await dispatch(read, options);
  const answer = named(read, response, retries);
  if (answer.ok) return passed;
  const { error } = answer;
  if (error.kind === 'authorization') {
    const source = passed.credentialSource ? ` from ${passed.credentialSource}` : '';
    return {
      ok: false,
      error,
      remedy: `The forge rejected the credential${source} for the check's pull-request read: give it read access to the repository's pull requests, replace or refresh it, or connect your GitHub identity again when per-user GitHub is on.`,
    };
  }
  if (error.kind === 'not_found') {
    return {
      ok: false,
      error,
      remedy: `The credential cannot see ${repo.host}/${repo.path}, or the repository does not exist: check the repository and the credential's access to it.`,
    };
  }
  return { ok: false, error };
}

/** The forge's own host for a check, as `dispatch` reads it for the same remote or repository. */
function accessHost(request: {
  host?: string;
  remote?: string;
  repo?: RepoRef;
}): string | undefined {
  if (request.remote !== undefined) return remoteHost(request.remote);
  return normalizeHost(request.repo?.host ?? request.host ?? '') || undefined;
}

/** The claim whose plugin a check selects: the rule `selectHost` applies to a dispatch. */
function accessClaim(
  discovery: PluginDiscovery,
  request: { remote?: string; repo?: RepoRef },
  own: string
): string {
  if (request.remote !== undefined) return remotePluginHost(discovery, request.remote, own);
  return request.repo ? repoClaim(request.repo, own) : own;
}

type PreReadRefusalKind = Exclude<ForgeAccessRefusalKind, 'authorization' | 'not_found'>;

/** A refusal the operator fixes, with their next step: the plugin's text, else forge's. */
function refused(
  error: ForgeError & { kind: PreReadRefusalKind },
  plugin?: DiscoveredPlugin,
  tokenEnvOverride?: string
): Extract<ForgeAccessCheck, { ok: false }> {
  return { ok: false, error, remedy: remedy(error.kind, plugin, tokenEnvOverride) };
}

/** Where a dispatch of an operation on a repository reads its credential from. */
export interface RepoCredentialSource {
  /**
   * The repository's own host, as the plugin is asked to reach it, such as `github.com` or
   * `github.com:443`. Where a credential is sent depends on this, not on the claim.
   */
  repository: string;
  /** The claim whose plugin serves the repository; it chooses the plugin and the names. */
  claim: string;
  plugin: DiscoveredPlugin;
  /** The variables the credential is read from, in the order dispatch tries them. */
  names: readonly string[];
  /** The `token_env` from Archon's config that replaced the plugin's own names, if any. */
  override?: string;
}

/**
 * The plugin and credential variables a dispatch of an operation on `repo` selects, so a
 * caller that builds the credential environment fills exactly the names dispatch reads.
 * `undefined` when no plugin claims the repository.
 */
export function repoCredentialSource(
  repo: RepoRef,
  discovery: PluginDiscovery
): RepoCredentialSource | undefined {
  const repository = normalizeHost(repo.host);
  const claim = repoClaim(repo, repository);
  const plugin = discovery.byHost.get(claim);
  if (plugin === undefined) return undefined;
  const { names, override } = credentialEnvNames(plugin, discovery, claim);
  return { repository, claim, plugin, names, ...(override ? { override } : {}) };
}

/**
 * The operator's next step for an `unsupported_op` or `no_credential` refusal of a read of
 * `repo`: the one `checkForgeAccess` gives for the plugin and credential that read selects.
 */
export function readRefusalRemedy(
  kind: Extract<PreReadRefusalKind, 'unsupported_op' | 'no_credential'>,
  repo: RepoRef,
  discovery: PluginDiscovery
): string | undefined {
  const source = repoCredentialSource(repo, discovery);
  if (source === undefined) return undefined;
  return remedy(kind, source.plugin, kind === 'no_credential' ? source.override : undefined);
}

function remedy(
  kind: PreReadRefusalKind,
  plugin: DiscoveredPlugin | undefined,
  tokenEnvOverride: string | undefined
): string {
  if (kind === 'no_plugin_for_host' || plugin === undefined) {
    return "Install a forge plugin that claims this host with `archon plugin add <owner/repo[/path][@tag]>`, or map the host to an installed plugin under `forge.hosts` in Archon's config.";
  }
  const { metadata } = plugin;
  // The plugin's own text names the variables it declares, which a configured token_env replaces.
  if (kind === 'no_credential' && tokenEnvOverride) {
    return `Set ${tokenEnvOverride}, the token_env Archon's config names for plugin ${metadata.name}, in Archon's env file or the run's environment.`;
  }
  const own = metadata.remedies?.[kind];
  if (own) return own;
  return kind === 'unsupported_op'
    ? replacePluginStep(plugin)
    : `Supply the credential plugin ${metadata.name} reads${metadata.token_env.length > 0 ? ` (${metadata.token_env.join(', ')})` : ''} in Archon's env file or the run's environment.`;
}

/**
 * How the operator gets a plugin version that serves a missing operation. Forge reads
 * no receipts, so it cannot tell whether `archon plugin add` owns what runs; it names
 * what runs and leaves ownership to `archon plugin list`, which shows each forge
 * receipt's executable. A configured entry's args are not echoed: they may hold a secret.
 */
function replacePluginStep({ metadata, origin, command }: DiscoveredPlugin): string {
  const plugin = `plugin ${metadata.name} ${metadata.version}`;
  const owned =
    "if `archon plugin list` shows a forge receipt for it, run `archon plugin update <id>` with that receipt's id, or the repair command the list prints for it; otherwise replace it with a version that supports the operation.";
  switch (origin) {
    case 'scanned':
      return `Update ${command}, which runs ${plugin}: ${owned}`;
    case 'configured':
      return `Update the executable or script that the \`forge\` entry for ${plugin} in Archon's config runs: ${owned}`;
    case 'source':
      return `Update Archon: this source checkout runs ${plugin}, so a newer revision is where a version that supports the operation comes from.`;
  }
}

async function runOperation(
  request: ForgeRequest,
  plugin: DiscoveredPlugin,
  token: string | undefined,
  hosts: DispatchHosts,
  options: DispatchOptions
): Promise<ForgeResponse> {
  const outcome = await runPluginProcess(plugin, ['op', request.op], {
    env: options.env ?? process.env,
    forge: plugin.metadata.forge,
    stdin: JSON.stringify(request),
    token,
    remote: request.op === 'resolve' ? request.remote : null,
    timeoutMs: options.timeoutMs,
    maxOutputBytes: options.maxOutputBytes,
    signal: options.signal,
  });
  // Once the plugin process started, a lost result is a lost mutation outcome.
  const lost = outcome.launched ? 'outcome_unknown' : 'refused';
  const failure = processFailure(outcome);
  if (failure) return errorResponse(request, failure, lost);
  const response = pluginResponse(outcome.stdout);
  if (!response.ok) {
    return errorResponse(
      request,
      {
        kind: 'invalid_response',
        message: `forge plugin returned an invalid ${request.op} response: ${response.problem}`,
      },
      lost
    );
  }
  if (
    response.value.operationId !== request.operationId ||
    response.value.ok !== (outcome.exitCode === 0) ||
    !matchesForgeOperationResponse(request, response.value, plugin.metadata, hosts.repository)
  ) {
    const field = mismatchedResultField(request, response.value);
    return errorResponse(
      request,
      {
        kind: 'invalid_response',
        message: `forge plugin returned an invalid response${field ? `: result field \`${field}\` does not answer the request` : ''}`,
      },
      lost
    );
  }
  return retainHostClaim(response.value, hosts.repository, hosts.selected);
}

function processFailure(outcome: PluginProcessResult): ForgeError | undefined {
  if (outcome.timedOut) return { kind: 'timeout', message: 'forge plugin timed out' };
  if (outcome.outputExceeded) {
    return { kind: 'process_failed', message: 'forge plugin output exceeded 16 MiB' };
  }
  if (outcome.spawnError || outcome.terminationError || ![0, 1].includes(outcome.exitCode ?? -1)) {
    return {
      kind: 'process_failed',
      message:
        outcome.spawnError ??
        outcome.terminationError ??
        `forge plugin exited ${String(outcome.exitCode)}: ${outcome.stderr.slice(0, 1000)}`,
      exitCode: outcome.exitCode,
    };
  }
  return undefined;
}

/**
 * Parse a plugin's stdout. A response that fails the schema names the failing schema paths and
 * issue codes, so a plugin built against an older result shape learns which field to change.
 * Never the received values: they are plugin output and may carry anything.
 */
function pluginResponse(
  stdout: string
): { ok: true; value: ForgeResponse } | { ok: false; problem: string } {
  let raw: unknown;
  try {
    raw = JSON.parse(stdout) as unknown;
  } catch {
    return { ok: false, problem: 'stdout is not JSON' };
  }
  const parsed = forgeResponseSchema.safeParse(raw);
  if (parsed.success) return { ok: true, value: parsed.data };
  const issues = parsed.error.issues;
  const shown = issues
    .slice(0, 5)
    .map(issue => `${issue.path.map(String).join('.') || '(root)'} ${issue.code}`);
  if (issues.length > shown.length) shown.push(`${String(issues.length - shown.length)} more`);
  return { ok: false, problem: shown.join('; ') };
}

function finish(
  request: ForgeRequest,
  plugin: ForgeDispatchResult['plugin'],
  response: ForgeResponse,
  retries: number,
  started: number
): ForgeDispatchResult {
  const audit = forgeOperationAuditSchema.parse({
    operationId: request.operationId,
    operation: request.op,
    target: requestTarget(request, response),
    plugin,
    result: forgeAuditResponse(response),
    retries,
    durationMs: Math.max(0, performance.now() - started),
    bodyStored: storedBody(request, response),
  });
  return { response, plugin, audit };
}
